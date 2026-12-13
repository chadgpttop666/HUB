// Sign a directory before packaging. The author's keys must never be in the package.
import { readFileSync, readdirSync, realpathSync, writeFileSync, renameSync } from "node:fs";
import { join, sep } from "node:path";
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import assert from "node:assert/strict";
const [, , directory, keyFile, previous] = process.argv;
assert(directory && keyFile, "node scripts/sign-extension.mjs <folder> <author.pem> [previous.pem]");
const root=realpathSync(directory);
function key(path) {
  assert(!realpathSync(path).startsWith(root+sep),"Ключи должны быть вне папки пакета");
  const k=createPrivateKey(readFileSync(path));
  assert.equal(k.asymmetricKeyType,"ed25519");
  return k;
}
const current=key(keyFile);
const publicKey=createPublicKey(current).export({format:"der",type:"spki"}).subarray(-32).toString("base64");
const files=[], seen=new Set(), signatureFile="hub-signature.json";
function walk(dir,prefix="") {
  for (const e of readdirSync(dir,{withFileTypes:true})) {
    const name=prefix+e.name;
    assert(!e.isSymbolicLink() && !/[\\:\x00-\x1f]/.test(e.name) && ![".git","node_modules","__MACOSX",".DS_Store","Thumbs.db"].includes(e.name), name);
    if(e.isDirectory()){walk(join(dir,e.name),name+"/");continue;}
    assert(e.isFile() && !seen.has(name.toLowerCase()),name);
    seen.add(name.toLowerCase());
    if(name===signatureFile)continue;
    const bytes=readFileSync(join(dir,e.name));
    assert(!bytes.includes("PRIVATE KEY-----"),"Обнаружен закрытый ключ");
    files.push({name,hash:createHash("sha256").update(bytes).digest("hex")});
  }
}
walk(root);
const m=JSON.parse(readFileSync(join(root,"manifest.json"),"utf8"));
assert(m.id && m.version && m.packageFormat===1 && [1,2].includes(m.minHubApi),"Проверьте id, version, packageFormat и minHubApi");
const text="HUB-extension-v1\n"+files.sort((a,b)=>Buffer.compare(Buffer.from(a.name),Buffer.from(b.name))).map(f=>Buffer.byteLength(f.name)+":"+f.name+":"+f.hash+"\n").join("");
const envelope={format:1,publicKey,signature:sign(null,Buffer.from(text),current).toString("base64")};
if(previous) envelope.rotation=sign(null,Buffer.from("HUB-rotate-v1\n"+m.id+"\n"+publicKey+"\n"),key(previous)).toString("base64");
const dest=join(root,signatureFile);
writeFileSync(dest+".tmp",JSON.stringify(envelope,null,2)+"\n",{flag:"wx"});
renameSync(dest+".tmp",dest);
console.log("SHA-256",createHash("sha256").update(Buffer.from(publicKey,"base64")).digest("hex"));
