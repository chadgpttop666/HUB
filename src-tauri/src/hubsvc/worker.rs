//! Обмен данными, обслуживание папок и расписание фоновых проверок.
use super::*;

impl Hub {
    fn phase(
        &self, app: &AppHandle, generation: u64, st: &sync::State, phase: &'static str, detail: String,
    ) -> Result<(), SyncError> {
        let progress = {
            let mut rt = self.rt();
            if rt.generation != generation {
                return Err(SyncError::msg("Сеанс синхронизации завершён"));
            }
            rt.progress.observe(&app.state::<Store>(), st);
            rt.progress.phase = phase;
            rt.progress.detail = detail;
            rt.progress.clone()
        };
        let _ = app.emit("hub://sync-progress", progress);
        Ok(())
    }

    fn checkpoint(&self, store: &Store, generation: u64, st: &sync::State) -> Result<(), SyncError> {
        let rt = self.rt();
        if rt.generation != generation {
            return Err(SyncError::msg("Сеанс синхронизации завершён"));
        }
        let key = store.data_key().map_err(SyncError::msg)?;
        sync::checkpoint(store, st, &self.sync_dir().join("state.json"), &key).map_err(SyncError::msg)
    }

    fn emit_changes(&self, app: &AppHandle, generation: u64, report: &mut sync::Report) {
        if report.changed.is_empty() || self.rt().generation != generation { return; }
        let namespaces = std::mem::take(&mut report.changed);
        let keys = std::mem::take(&mut report.changed_keys);
        if keys.iter().any(|(ns, keys)| keys.iter().any(|key| crate::reminders::is_reminder_key(ns, key))) {
            app.state::<crate::reminders::Reminders>().changed();
        }
        #[cfg(desktop)]
        if namespaces.contains("chronos") { app.state::<crate::chronos_quick::ChronosQuick>().changed(); }
        let _ = app.emit("hub://data-changed", json!({ "namespaces": namespaces, "keys": keys }));
    }

    fn run_once(&self, app: &AppHandle, maintenance: bool) {
        let store = app.state::<Store>();
        let (generation, mut st) = {
            let mut rt = self.rt();
            if !store.is_open() || rt.target.is_none() || self.busy.load(Ordering::SeqCst) { return; }
            if rt.state.as_ref().is_some_and(|s|s.paused) {return;}
            let Some(st) = rt.state.take() else { return };
            self.busy.store(true, Ordering::SeqCst);
            rt.progress.state = "running".into();
            rt.progress.problem = None;
            rt.progress.last_attempt = Some(now_ms());
            rt.progress.retry_at = None;
            rt.progress.transfer = TransferProgress::default();
            (rt.generation, st)
        };
        let mut report = sync::Report::default();
        let mut result = (|| {
            self.phase(app, generation, &st, "prepare", String::new())?;
            let r = {
                let mut rt = self.rt();
                if rt.generation != generation { return Err(SyncError::msg("Сеанс синхронизации завершён")); }
                self.rclone(&store, &mut rt).map_err(SyncError::msg)?;
                rt.rclone.as_ref().expect("rclone есть").clone()
            };
            if !st.bootstrapped {
                sync::bootstrap(&store, &mut st).map_err(SyncError::msg)?;
            }
            let exchange = sync::exchange(&store, &r, &mut st, &mut report, |step, st, report| {
                if matches!(step, sync::ExchangeStep::ReserveSequence) { return self.checkpoint(&store, generation, st); }
                if matches!(step, sync::ExchangeStep::Receiving) { self.checkpoint(&store, generation, st)?; }
                {
                    let mut rt = self.rt();
                    if rt.generation != generation { return Err(SyncError::msg("Сеанс синхронизации завершён")); }
                    rt.progress.transfer = TransferProgress::from(&*report);
                }
                self.emit_changes(app, generation, report);
                let phase = match step {
                    sync::ExchangeStep::Receiving => "check",
                    sync::ExchangeStep::Downloading => "receive",
                    _ => "send",
                };
                self.phase(app, generation, st, phase, String::new())
            });
            // Фиксируем получение и отправку до резервного копирования, даже если успела только одна стадия.
            let checkpoint = self.checkpoint(&store, generation, &st);
            self.emit_changes(app, generation, &mut report);
            checkpoint?;
            exchange?;

            let (key_target, keys_pending, recovery) = {
                let rt = self.rt();
                if rt.generation != generation { return Ok(()); }
                let change = self.apply_recovery_update(&store).map_err(SyncError::msg)?;
                let uploaded = store.get_json("hub", RECOVERY_UPLOADED).map_err(SyncError::msg)?
                    .and_then(|value| serde_json::from_value::<RecoveryUpdate>(value).ok());
                let recovery = change.filter(|change| Some(change) != uploaded.as_ref());
                (rt.target.clone(), rt.keys_pending, recovery)
            };
            if let Some(target) = key_target.filter(|_| keys_pending || recovery.is_some()) {
                self.phase(app, generation, &st, "keys", String::new())?;
                let local = self.read_keys().ok_or_else(|| SyncError::msg("Локальный файл ключей не читается"))?;
                let mut kf = local.clone();
                if !keys_pending {
                    if let Some(remote) = remote_keys(&target).map_err(SyncError::msg)? {
                        if remote.id != local.id { return Err(SyncError::msg("На Drive находится другой хаб")); }
                        kf = remote;
                    }
                    kf.by_recovery = recovery.as_ref().expect("ожидается новый ключ").wrap.clone();
                }
                let base = Rclone::base(&target).map_err(SyncError::msg)?;
                let json = serde_json::to_vec_pretty(&kf).map_err(|e| SyncError::msg(e.to_string()))?;
                let o = base.run(&["rcat", &rclone::base_path(&target, "keys.json")], Some(&json));
                if !o.ok { return Err(SyncError::from_output(&o)); }
                let mut rt = self.rt();
                if rt.generation == generation {
                    // Если одновременно сменили пароль, следующий проход должен загрузить новый файл.
                    if keys_pending {
                        rt.keys_pending = self.read_keys().and_then(|current| serde_json::to_vec_pretty(&current).ok()).as_deref() != Some(json.as_slice());
                        st.key_upload_pending = rt.keys_pending;
                    }
                    if let Some(change) = recovery.filter(|change| change.wrap == kf.by_recovery) {
                        store.set_json_quiet("hub", RECOVERY_UPLOADED, &json!(change)).map_err(SyncError::msg)?;
                    }
                }
            }

            if maintenance {
                let maintenance_problem = self.maintain(app, &store, generation, &r, &mut st)?;
                let mut rt = self.rt();
                if rt.generation == generation {
                    rt.progress.maintenance_problem = maintenance_problem;
                    rt.last_maintenance = now_ms();
                }
            }
            Ok(())
        })();
        {
            let mut rt = self.rt();
            if rt.generation == generation {
                rt.progress.observe(&store, &st);
                rt.state = Some(st);
                if let Err(err) = self.save_runtime(&store, &mut rt) {
                    if result.is_ok() {
                        rt.progress.phase = "save";
                        result = Err(SyncError::msg(err));
                    }
                }
                match result {
                    Ok(()) => {
                        rt.progress.state = "idle".into();
                        rt.progress.phase = "";
                        rt.progress.detail.clear();
                    }
                    Err(err) => {
                        rt.progress.state = if err.kind == "offline" { "offline".into() } else { "error".into() };
                        rt.progress.problem = Some(err);
                        rt.progress.retry_at = Some(now_ms().saturating_add(RETRY_MS));
                    }
                }
            }
        }
        self.busy.store(false, Ordering::SeqCst);
        let _ = app.emit("hub://sync", self.status(&store));
    }

    fn maintain(
        &self, app: &AppHandle, store: &Store, generation: u64, r: &Rclone, st: &mut sync::State,
    ) -> Result<Option<SyncError>, SyncError> {
        self.phase(app, generation, st, "snapshot", String::new())?;
        let mut warning = sync::archive_hub(r, st).err();
        let wd = self.sync_dir().join("bisync");
        for def in Self::folder_defs(store) {
            let folder = self.rt().folders.get(&def.id).cloned();
            let Some(mut folder) = folder else { continue };
            if !folder.started || folder.path.is_empty() || folder.problem.as_ref().is_some_and(|p| !["offline", "error"].contains(&p.kind.as_str())) {
                continue;
            }
            self.phase(app, generation, st, "folders", def.name.clone())?;
            match sync::folder_sync(r, &def, Path::new(&folder.path), &wd.join(&def.id), false, false) {
                Ok(_) => {
                    folder.problem = None;
                    folder.last_sync = Some(now_ms());
                    self.phase(app, generation, st, "snapshot", def.name.clone())?;
                    if let Err(err) = sync::snapshot(r, st, &format!("folder-{}", def.id), &format!("folders/{}", def.id)) {
                        warning = Some(err);
                    }
                }
                Err(err) => folder.problem = Some(err),
            }
            let mut rt = self.rt();
            if rt.generation != generation { return Ok(warning); }
            rt.folders.insert(def.id, folder);
        }
        Ok(warning)
    }

    /// В открытом Хабе проверяем новые данные чаще. Снимки и папки — по прежнему интервалу.
    pub fn spawn_worker(app: AppHandle) {
        std::thread::spawn(move || {
            let mut previous_pending = 0;
            loop {
                let hub = app.state::<Hub>();
                let wake = {
                    let (m, c) = &hub.wake;
                    let guard = m.lock().unwrap_or_else(|e| e.into_inner());
                    let (mut flags, _) = c.wait_timeout_while(guard, Duration::from_secs(1), |w| !w.manual && !w.activity)
                        .unwrap_or_else(|e| e.into_inner());
                    std::mem::take(&mut *flags)
                };
                let store = app.state::<Store>();
                if !store.is_open() { continue; }
                let foreground = hub.foreground.load(Ordering::SeqCst);
                let now = now_ms();
                let (due, maintenance, progress) = {
                    let mut rt = hub.rt();
                    if rt.target.is_none() { continue; }
                    let Some(st) = &rt.state else { continue };
                    let (pending, last_edit) = sync::pending_info(&store, st);
                    let quiet_period_done = pending > 0 && now.saturating_sub(last_edit) >= QUIET_AFTER_EDIT_MS;
                    let leaving_with_edits = wake.activity && !foreground && pending > 0;
                    let since_attempt = now.saturating_sub(rt.progress.last_attempt.unwrap_or(0));
                    let resumed = wake.activity && foreground && since_attempt >= MIN_RESUME_CHECK_MS;
                    let returned = foreground && (wake.online || wake.resumed) && since_attempt >= MIN_RESUME_CHECK_MS;
                    let interval = if foreground { FOREGROUND_SYNC_MS } else { BACKGROUND_SYNC_MS };
                    let due = wake.manual || returned || (rt.progress.retry_at.is_none_or(|retry| now >= retry)
                        && (quiet_period_done || leaving_with_edits || resumed || since_attempt >= interval));
                    let maintenance = wake.manual || (pending == 0 && now.saturating_sub(rt.last_maintenance) >= BACKGROUND_SYNC_MS);
                    rt.progress.pending = pending;
                    let progress = (pending != previous_pending).then(|| rt.progress.clone());
                    previous_pending = pending;
                    (due, maintenance, progress)
                };
                if due { hub.run_once(&app, maintenance); }
                else if let Some(progress) = progress { let _ = app.emit("hub://sync-progress", progress); }
            }
        });
    }
}
