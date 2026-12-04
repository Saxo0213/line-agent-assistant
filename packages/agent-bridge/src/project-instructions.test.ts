import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {describe,expect,it} from 'vitest';
import {NO_LOCAL_FILE_MEMORY_RULE,ensureNoLocalFileMemoryRule,projectInstructionDigest,withNoLocalFileMemoryRule} from './project-instructions.js';

describe('no local file memory rule',()=>{
  it('adds the rule once to a text and keeps a text that has it',()=>{
    expect(withNoLocalFileMemoryRule(null)).toBe(`${NO_LOCAL_FILE_MEMORY_RULE}\n`);
    const once=withNoLocalFileMemoryRule('@AGENTS.md\n');
    expect(once).toBe(`@AGENTS.md\n\n${NO_LOCAL_FILE_MEMORY_RULE}\n`);
    expect(withNoLocalFileMemoryRule(once)).toBe(once);
  });
  it('writes CLAUDE.md of the workspace, changes the digest once and leaves a folder at that path alone',()=>{
    const dir=mkdtempSync(join(tmpdir(),'claude-rule-'));
    try {
      const before=projectInstructionDigest(dir);
      expect(ensureNoLocalFileMemoryRule(dir)).toBe(true);
      const after=projectInstructionDigest(dir);
      expect(after).not.toBe(before);
      expect(readFileSync(join(dir,'CLAUDE.md'),'utf8')).toBe(`${NO_LOCAL_FILE_MEMORY_RULE}\n`);
      expect(ensureNoLocalFileMemoryRule(dir)).toBe(true);
      expect(projectInstructionDigest(dir)).toBe(after);
      writeFileSync(join(dir,'CLAUDE.md'),'@AGENTS.md\n');
      expect(ensureNoLocalFileMemoryRule(dir)).toBe(true);
      expect(readFileSync(join(dir,'CLAUDE.md'),'utf8')).toBe(`@AGENTS.md\n\n${NO_LOCAL_FILE_MEMORY_RULE}\n`);
    } finally {rmSync(dir,{recursive:true,force:true});}
    const folder=mkdtempSync(join(tmpdir(),'claude-rule-dir-'));
    try {
      writeFileSync(join(folder,'x'),'');
      expect(ensureNoLocalFileMemoryRule(join(folder,'x'))).toBe(false);
    } finally {rmSync(folder,{recursive:true,force:true});}
  });
});
