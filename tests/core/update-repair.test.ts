import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SystemUpdateManager } from '../../src/core/system/update-manager.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive:true, force:true }); });
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'cph-repair-'));
  dirs.push(dir);
  const origin = join(dir, 'origin'), root = join(dir, 'app');
  const git = (cwd:string, ...args:string[]) => execFileSync('git', ['-c','user.name=Test','-c','user.email=test@example.invalid', ...args], {cwd, encoding:'utf8', stdio:'pipe'}).trim();
  const write = (cwd:string,file:string,text:string) => writeFileSync(join(cwd,file),text);
  const commit = () => { git(origin,'add','.'); git(origin,'commit','-m','release'); };
  git(dir,'init','-b','main',origin);
  mkdirSync(join(origin,'src'));
  write(origin,'package.json','{"version":"1.0.0"}');
  write(origin,'src/app.js','const value = 1;');
  write(origin,'README.md','original');
  write(origin,'.gitignore','data/\n.env\n');
  commit(); git(dir,'clone',origin,root);
  write(root,'.env','local');
  const mgr = new SystemUpdateManager({rootDir:root, dbPath:':memory:', db:null});
  async function apply(check:any) {
    const job = mgr.startUpdate({targetSha:check.remoteSha,repairFingerprint:check.driftFingerprint,immediate:true,_dryRunNoRestart:true});
    await expect.poll(()=>mgr.activeJob,{timeout:8000}).toBeNull();
    return job;
  }
  return {mgr,root,origin,write,git,commit,apply,read:(file:string)=>readFileSync(join(root,file),'utf8')};
}
describe('tracked file repair', () => {
  it('repairs the same commit and keeps recoverable edits and unrelated files', async () => {
    const {mgr,root,write,read,git,apply}=fixture();
    write(root,'README.md','edited'); unlinkSync(join(root,'src/app.js')); write(root,'mine.txt','private');
    const check=await mgr.checkForUpdates();
    expect(check).toMatchObject({hasUpdate:true,needsRepair:true,driftCount:2,aheadCount:0,updateMode:'backend-hot-restart'});
    expect(()=>mgr.startUpdate({targetSha:check.remoteSha})).toThrow(/未提交/);
    const job=await apply(check);
    expect(job.status,job.error).toBe('succeeded');
    expect(read('src/app.js')).toBe('const value = 1;'); expect(read('README.md')).toBe('original');
    expect(read('.env')).toBe('local'); expect(read('mine.txt')).toBe('private');
    expect(git(root,'show',`${job.codeBackupRef}:README.md`)).toBe('edited');
    expect((await mgr.checkForUpdates()).hasUpdate).toBe(false);
  });
  it('aligns local edits and incoming changes together, including additions and deletions', async()=>{
    const {mgr,root,origin,write,commit,apply,read,git}=fixture();
    write(root,'src/app.js','const local = true;');
    unlinkSync(join(origin,'README.md'));
    for(let i=0;i<85;i++) write(origin,`note-${i}.md`,'new');
    commit();
    const check=await mgr.checkForUpdates();
    expect(check.changedFilesCount).toBe(87);
    expect(check.changedFileStats).toHaveLength(87);
    const job=await apply(check);
    expect(job.status,job.error).toBe('succeeded');
    expect(read('note-84.md')).toBe('new');expect(()=>read('README.md')).toThrow();
    expect(read('src/app.js')).toBe('const value = 1;');
    expect(git(root,'rev-parse','HEAD')).toBe(check.remoteSha);
    expect((await mgr.checkForUpdates()).hasUpdate).toBe(false);
  });
  it('does not replace a private file even when it is ignored by Git',async()=>{
    const {mgr,origin,write,git,apply,read}=fixture();
    write(origin,'.env','upstream');git(origin,'add','-f','.env');git(origin,'commit','-m','bad package');
    const job=await apply(await mgr.checkForUpdates());
    expect(job.error).toContain('受保护路径');expect(read('.env')).toBe('local');
  });
  it('rejects stale confirmations and untracked collisions before switching', async()=>{
    const {mgr,root,origin,write,commit,apply,read}=fixture();
    write(root,'README.md','first'); const stale=await mgr.checkForUpdates();write(root,'README.md','second');
    expect((await apply(stale)).status).toBe('failed');expect(read('README.md')).toBe('second');
    write(root,'mine.txt','keep');write(origin,'mine.txt','incoming');commit();
    expect((await apply(await mgr.checkForUpdates())).error).toContain('未跟踪文件');expect(read('mine.txt')).toBe('keep');
  });
  it('rolls back a broken mixed update and restores both staged and unstaged content',async()=>{
    const {mgr,root,origin,write,commit,apply,read,git}=fixture();
    write(root,'README.md','staged');git(root,'add','README.md');write(root,'README.md','local');
    write(origin,'src/app.js','const = broken;');commit();
    const check=await mgr.checkForUpdates();expect(check.changedFilesCount).toBe(2);
    const job=await apply(check);expect(job.error).toContain('语法校验失败');
    expect(git(root,'rev-parse','HEAD')).toBe(check.localSha);expect(read('README.md')).toBe('local');
    expect(git(root,'show',':README.md')).toBe('staged');
  });
});
