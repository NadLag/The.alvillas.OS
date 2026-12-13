import process from "node:process";
import { constants,copyFileSync,existsSync,readFileSync,realpathSync,statSync,openSync,fsyncSync,closeSync } from "node:fs";
import { basename,dirname,join,resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function copySegment(operation,pgPath,name) {
  const data=realpathSync(process.cwd());
  const root=dirname(data);
  const archiving=operation==="archive";
  if(!/^alvillas-pitr-[A-Za-z0-9]+$/u.test(basename(root)) || !["archive","restore"].includes(operation) ||
    basename(data)!==(archiving?"source":"recovered") || realpathSync(dirname(fileURLToPath(import.meta.url)))!==root)
    throw Error("Unexpected local recovery directory");
  if(!/^(?:[A-F0-9]{24}(?:\.[A-F0-9]{8}\.backup|\.partial)?|[A-F0-9]{8}\.history)$/u.test(name))
    throw Error("Invalid WAL filename");
  const archive=join(root,"archive"),wal=join(data,"pg_wal"),live=resolve(data,pgPath);
  if(realpathSync(archive)!==archive || realpathSync(wal)!==wal || dirname(live)!==wal ||
      (archiving?basename(live)!==name:!["RECOVERYXLOG","RECOVERYHISTORY"].includes(basename(live))))
    throw Error("Unexpected WAL path");
  const stored=join(archive,name);
  const from=archiving?live:stored,to=archiving?stored:live;
  if(!existsSync(from) || realpathSync(from)!==from || !statSync(from).isFile())return false;
  if(existsSync(to))return archiving && realpathSync(to)===to && readFileSync(to).equals(readFileSync(from));
  copyFileSync(from,to,constants.COPYFILE_EXCL);
  const fd=openSync(to,"r+");
  try{fsyncSync(fd)}finally{closeSync(fd)}
  return true;
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try{if(!copySegment(...process.argv.slice(2)))process.exitCode=1}
  catch{process.exitCode=1}
}
