import {mkdirSync,writeFileSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {config,passwordHash} from '../src/owner.js';

if (!process.stdout.isTTY) throw new Error('Run interactively in a private terminal.');
const username=process.argv[2] || 'owner';
const password=randomBytes(24).toString('base64url');
const credentials=config(username,await passwordHash(password))!;
mkdirSync('.data',{recursive:true,mode:0o700});
writeFileSync('.data/owner.json',JSON.stringify(credentials),{mode:0o600,flag:'wx'});
console.log('Store this one-time display in your password manager. Do not share terminal output.');
console.log('Username',username,'\nPassword',password);
console.log('Restart npm start and open http://127.0.0.1:4310/owner');
