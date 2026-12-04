import {createHash} from 'node:crypto';
import {lstatSync,readFileSync,statSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';

const FILES=['CLAUDE.md','AGENTS.md'] as const;
const MAX_HASHED_BYTES=1024*1024;

/**
 * Digest of the project instruction files of a working directory. The resident Claude process reads CLAUDE.md (and the AGENTS.md it imports)
 * once at start, so a change of these files must replace the process. Present, absent and changed all give a different digest.
 */
export function projectInstructionDigest(workspace:string):string {
  const hash=createHash('sha256');
  for(const name of FILES) {
    const path=join(workspace,name);
    hash.update(`${name}\0`);
    try {
      const info=statSync(path);
      if(!info.isFile()) {hash.update('other\0');continue;}
      if(info.size>MAX_HASHED_BYTES) hash.update(`large:${info.size}:${info.mtimeMs}\0`);
      else hash.update('file\0').update(readFileSync(path)).update('\0');
    } catch {hash.update('absent\0');}
  }
  return hash.digest('hex');
}

/** One line for the workspace CLAUDE.md. Facts and workflows of a conversation go to the MCP memory and skill tools, never to a local file. */
export const NO_LOCAL_FILE_MEMORY_RULE='Do not use local file memory (for example MEMORY.md or memory files): keep facts and workflows with the MCP tools save_memory and manage_skill.';

/** The text of CLAUDE.md with the rule once at the end. A text that has the rule already is returned as it is. */
export function withNoLocalFileMemoryRule(existing:string|null):string {
  if(existing!==null&&existing.includes(NO_LOCAL_FILE_MEMORY_RULE)) return existing;
  const base=existing===null?'':existing.replace(/\s+$/,'');
  return base===''?`${NO_LOCAL_FILE_MEMORY_RULE}\n`:`${base}\n\n${NO_LOCAL_FILE_MEMORY_RULE}\n`;
}

/**
 * Makes sure that CLAUDE.md of the workspace holds the rule. Creates the file when it is absent and adds the rule to an existing file.
 * A link or a folder at that path is left as it is (returns false). Returns true when the file holds the rule after the call.
 * A change of CLAUDE.md changes projectInstructionDigest, so the resident process is replaced on the next job.
 */
export function ensureNoLocalFileMemoryRule(workspace:string):boolean {
  const path=join(workspace,'CLAUDE.md');
  try {
    let existing:string|null=null;
    try {
      const info=lstatSync(path);
      if(!info.isFile()) return false;
      existing=readFileSync(path,'utf8');
    } catch(error) {
      if((error as NodeJS.ErrnoException).code!=='ENOENT') return false;
    }
    const next=withNoLocalFileMemoryRule(existing);
    if(next!==existing) writeFileSync(path,next,'utf8');
    return true;
  } catch {return false;}
}
