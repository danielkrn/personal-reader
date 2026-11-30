import { spawn } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
const [pidPath, heartbeatPath] = process.argv.slice(2);
process.on('SIGTERM', () => {});
const childCode = `const fs=require('node:fs');process.on('SIGTERM',()=>{});setInterval(()=>fs.appendFileSync(${JSON.stringify(heartbeatPath)},'x'),25);`;
const descendant = spawn(process.execPath, ['-e', childCode], { stdio: 'ignore' });
writeFileSync(pidPath, JSON.stringify({ parent: process.pid, descendant: descendant.pid }));
setInterval(() => appendFileSync(heartbeatPath, 'p'), 25);
