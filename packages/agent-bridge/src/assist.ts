import {readdir,stat} from 'node:fs/promises';
import {join} from 'node:path';
import type {AccountRef} from './child-environment.js';

/** Default and largest time of one Codex assist run. */
export const ASSIST_DEFAULT_TIMEOUT_MS=10*60_000;
/** The most generated image files that one assist result lists. */
export const ASSIST_MAX_GENERATED_IMAGES=50;

export interface AssistRequest {
  /** The full prompt for Codex. */
  prompt:string;
  /** The folder where Codex works (it can write there). It must exist. */
  workspacePath:string;
  timeoutMs:number;
  /** Account source. Absent = the system source. */
  account?:AccountRef;
}
export interface AssistResult {
  /** The final Codex text. */
  text:string;
  /** The Codex thread id. */
  threadId:string;
  /** Absolute paths of the images that the Codex image generation saved for this thread. */
  generatedImages:string[];
}
/** Why an assist run did not give a result. The message is fixed text; it never has the prompt. */
export type AssistFailureCode='unavailable'|'not_signed_in'|'timeout'|'failed';
export class AssistError extends Error {
  constructor(readonly code:AssistFailureCode,message:string) {super(message);this.name='AssistError';}
}

/** Workspace write sandbox, user config (and with it every MCP server) ignored. The prompt comes on stdin. */
export function codexAssistArguments(workspace:string):string[] {
  return ['exec','--ignore-user-config','--ignore-rules','--json','--sandbox','workspace-write','--skip-git-repo-check','-C',workspace,'-'];
}

/** Absolute paths of the files in `<codexHome>/generated_images/<threadId>/`, sorted by name. A missing folder gives an empty list. */
export async function listGeneratedImages(codexHome:string,threadId:string):Promise<string[]> {
  if(!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}$/.test(threadId)) return [];
  const folder=join(codexHome,'generated_images',threadId);
  let names:string[];
  try {names=await readdir(folder);} catch {return [];}
  const files:string[]=[];
  for(const name of names.sort()) {
    if(files.length>=ASSIST_MAX_GENERATED_IMAGES) break;
    const file=join(folder,name);
    if(await stat(file).then(facts=>facts.isFile(),()=>false)) files.push(file);
  }
  return files;
}
