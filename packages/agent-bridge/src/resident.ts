import {asIdentifier,asObject,parseJsonl} from './jsonl.js';
import {randomUUID} from 'node:crypto';
import {claudeIsTaskNotification,claudeIsTurnActivity,claudeResultOf,claudeSubagentEvent,claudeUserTurnLine,interruptRequestLine,isUserEcho} from './claude.js';
import {MAX_RELAY_QUEUE,planRelay,RELAY_POLL_MS,RELAY_SPAWN_GRACE_MS,type RelayItem} from './relay.js';
import type {RunningProcess} from './process-runner.js';

/**
 * Resident stream-json host. Port of CliTalkAgent stream_json_host.rs.
 * One process serves many turns. One reader reads stdout for the whole life of the process.
 * AgentCliBridge does not use this module yet.
 */

/** CliTalkAgent TURN_POLL_INTERVAL (stream_json_host.rs:45). */
export const RESIDENT_POLL_MS=500;
/** Fresh drain: quiet time and total time (stream_json_host.rs:480-490). */
export const RESIDENT_DRAIN_QUIET_MS=300;
export const RESIDENT_DRAIN_MAX_MS=2000;
export const RESIDENT_STDERR_TAIL_BYTES=64*1024;
export const RESIDENT_DEFAULT_IDLE_MS=600_000;
export const RESIDENT_MIN_IDLE_MS=60_000;
/** After the process exits, wait this long for the last output of the pipes. */
const PIPE_GRACE_MS=250;

export type ResidentEndReason='result'|'stalled'|'ended'|'timeout'|'cancelled'|'interrupted';
export type ResidentTurnEvent=
  |{type:'line';value:unknown}
  /** The CLI read the steer line with this uuid into the conversation (the user echo). */
  |{type:'steer_echo';uuid:string}
  /** A `result` line that ended no turn: a steer had no echo yet, so the turn goes on and the next `result` is the final one. */
  |{type:'segment_result';value:unknown}
  |{type:'end';reason:ResidentEndReason;stalledMs?:number;/** Only for 'ended': the last stderr text of the process. */stderrTail?:string;
    /** Only for 'timeout' and 'stalled': the uuids of steer lines that had no echo. The caller resets the process and returns these messages to pending. */unechoedSteers?:string[]};
/** The answer of steer(): 'accepted' = the line is written; 'too_late' = no running turn of this job or its result is already read; 'unsupported' = no live process to write to. */
export type ResidentSteerResult='accepted'|'too_late'|'unsupported';
export type ResidentCloseReason='idle'|'ended'|'cancelled'|'reset'|'replaced'|'stale'|'closed';

export interface ResidentInfo {
  key:string;argsHash:string;cwd:string|undefined;spawnedAt:number;lastActivity:number;
  turnsCompleted:number;capturedSessionId:string|undefined;turnLocked:boolean;stale:boolean;
  toolCallsInFlight:number;currentJobId:string|undefined;
  /** The count of background sub-agents of this process that have not ended. */
  openSubagents:number;
  /** True for an entry that the idle reap and the capacity limit skip (a resident schedule). A stale pinned entry is reaped like any idle entry. */
  pinned:boolean;
}
export interface ResidentReaped {key:string;turnsCompleted:number;capturedSessionId:string|undefined;cwd:string|undefined;/** CLAUDE_CONFIG_DIR of the resident, when it had one. */claudeConfigDir?:string;
  /** The time (epoch ms) of the checkpoint request that the Agent made on this resident, when it made one. */checkpointRequested?:number}
export interface ResidentTimers {
  setTimeout(callback:()=>void,ms:number):unknown;
  clearTimeout(handle:unknown):void;
  setInterval(callback:()=>void,ms:number):unknown;
  clearInterval(handle:unknown):void;
}
export interface ResidentLineSignal {
  key:string;value:unknown;
  /** True while a turn holds the turn lock (CliTalkAgent sync_active). A later relay will use this. */
  syncActive:boolean;
}
export interface ResidentHostOptions {
  idleMs?:number;
  now?:()=>number;
  timers?:ResidentTimers;
  /** Sink hook. It sees every stdout line, also a line between turns. Relay (T20) will use it. A throw is ignored. */
  onLine?:(signal:ResidentLineSignal)=>void;
  /** Most live entries. A new spawn at this limit reaps the idle entry with the oldest lastActivity. Default: no limit. */
  maxResidents?:number;
}
/** Event of a spawn that could not make room: each live entry is busy. The spawn still happens. */
export interface ResidentCapacityExceeded {key:string;live:number;max:number}
/**
 * A background sub-agent of a resident process. `jobId` is the job whose turn started it (the last job of the process when no turn runs).
 * `interrupted`: the process closed (reset, job cancel, exit) while these jobs still had running sub-agents.
 */
export type ResidentSubagentEvent=
  |{type:'started';key:string;jobId:string;taskId:string;title:string;task:string}
  |{type:'ended';key:string;jobId:string;taskId:string;status:'completed'|'failed';failureCode?:string;chars:number}
  |{type:'interrupted';key:string;jobIds:string[]};
/** Texts of autonomous results for one key. The texts are stripped and ready to deliver. */
export interface ResidentAutonomousReply {key:string;texts:string[]}
export interface ResidentTurnRequest {
  key:string;jobId:string;message:string;timeoutMs:number;
  /** 0 = stall check off. */
  stallMs:number;
  cancelled:()=>boolean;
}

interface Box {value:unknown}
interface TurnQueue {boxes:Box[];wake:(()=>void)|null}
interface Entry {
  key:string;argsHash:string;cwd:string|undefined;claudeConfigDir?:string;child:RunningProcess;
  spawnedAt:number;lastActivity:number;lastTurnEvent:number;
  toolCallsInFlight:number;turnLocked:boolean;syncActive:boolean;currentJobId:string|undefined;
  /** The job of the latest turn. It stays after the turn, so a sub-agent that a later autonomous turn starts has a job. */
  lastJobId:string|undefined;
  /** Running background sub-agents: task id -> job id. In memory only; the process owns them. */
  subagents:Map<string,string>;
  turnsCompleted:number;capturedSessionId:string|undefined;stale:boolean;
  stderrTail:Buffer;needsDrain:boolean;
  turn:TurnQueue|null;lock:Promise<void>;pending:number;
  closed:boolean;exited:boolean;
  /** See ResidentInfo.pinned. Fixed when the process starts. */
  pinned:boolean;
  /** True for a resident whose process the host does not read (AGY over ACP). The owner runs the turns (`beginExternalTurn`). */
  external:boolean;
  /** Relay signals (CliTalkAgent sink): see stream_json_host.rs StreamEntry. */
  sawActivitySinceResult:boolean;originTaskNotification:boolean;resultSeq:number;
  relayQueue:RelayItem[];relayHighWater:number;
  /** The checkpoint request of the Agent (checkpoint_session), in memory only: the time of the request. */
  checkpointRequestedAt?:number;
  /** Steer and interrupt state of the current turn. Cleared at the turn start and the turn end. */
  /** resultTaken: any `result` of the turn was read, a segment too (steer is then too late). finalTaken: the final `result` was read (interrupt is then useless). */
  turnWritten:boolean;resultTaken:boolean;finalTaken:boolean;interruptRequested:boolean;steerPending:string[];
}

const defaultTimers:ResidentTimers={
  setTimeout:(callback,ms)=>setTimeout(callback,ms),
  clearTimeout:handle=>clearTimeout(handle as ReturnType<typeof setTimeout>),
  setInterval:(callback,ms)=>{const handle=setInterval(callback,ms);handle.unref?.();return handle;},
  clearInterval:handle=>clearInterval(handle as ReturnType<typeof setInterval>),
};

export class ResidentHost {
  private readonly entries=new Map<string,Entry>();
  private readonly closedListeners=new Set<(event:{key:string;reason:ResidentCloseReason})=>void>();
  private readonly reapedListeners=new Set<(event:ResidentReaped)=>void>();
  private idleMs:number;
  private maxResidents:number;
  /** The limit from the constructor. setMaxResidents never goes above it. */
  private readonly hardMaxResidents:number;
  private readonly capacityListeners=new Set<(event:ResidentCapacityExceeded)=>void>();
  private readonly now:()=>number;
  private readonly timers:ResidentTimers;
  private readonly sink:((signal:ResidentLineSignal)=>void)|undefined;
  private reaperHandle:unknown;
  private relayHandle:unknown;
  private relayTarget:((key:string)=>boolean)|undefined;
  private readonly autonomousListeners=new Set<(event:ResidentAutonomousReply)=>void>();
  private readonly subagentListeners=new Set<(event:ResidentSubagentEvent)=>void>();
  /** Key-level lock: the tail of the waiter chain, and the number of holders and waiters of each key. */
  private readonly keyTails=new Map<string,Promise<void>>();
  private readonly keyHolders=new Map<string,number>();
  constructor(options:ResidentHostOptions={}) {
    this.idleMs=Math.max(RESIDENT_MIN_IDLE_MS,options.idleMs??RESIDENT_DEFAULT_IDLE_MS);
    this.now=options.now??(()=>Date.now());
    this.timers=options.timers??defaultTimers;
    this.sink=options.onLine;
    this.maxResidents=options.maxResidents!==undefined&&options.maxResidents>=1?Math.floor(options.maxResidents):Number.POSITIVE_INFINITY;
    this.hardMaxResidents=this.maxResidents;
  }

  /**
   * Change the most live entries (an integer from 1 to the constructor limit; other values are clamped).
   * When the new limit is below the live count, close idle entries, oldest lastActivity first, until the count fits.
   * A busy entry (turn lock, pending turn, key lock) stays and closes later by the normal rules.
   * The close reason is 'idle' and the reaped listeners run, the same as a spawn at the limit.
   */
  setMaxResidents(maxResidents:number):void {
    const wanted=Number.isFinite(maxResidents)?Math.floor(maxResidents):this.hardMaxResidents;
    this.maxResidents=Math.min(this.hardMaxResidents,Math.max(1,wanted));
    while(this.unpinnedCount()>this.maxResidents) {
      const victim=this.oldestIdle(undefined);
      if(victim===undefined) return;
      this.close(victim,'idle',true);
    }
  }

  /** Scan interval: idle / 4, from 30 s to 300 s (stream_json_host.rs:1322-1329). */
  get reapIntervalMs():number {return Math.min(300_000,Math.max(30_000,Math.floor(this.idleMs/4)));}

  /** Change the idle time (at least 60 s). A running reaper timer restarts with the new scan interval. */
  setIdleMs(idleMs:number):void {
    this.idleMs=Math.max(RESIDENT_MIN_IDLE_MS,idleMs);
    if(this.reaperHandle!==undefined) {this.stopReaper();this.startReaper();}
  }

  has(key:string):boolean {return this.entries.has(key);}
  /** The snapshot of every live entry that the predicate accepts. */
  infosWhere(predicate:(key:string)=>boolean):ResidentInfo[] {
    return [...this.entries.values()].filter(entry=>predicate(entry.key)).map(entry=>this.snapshot(entry));
  }
  /**
   * Port of CliTalkAgent arm_checkpoint: sets the checkpoint flag of a live entry (the time of the request). The flag is in memory only.
   * The next idle reap of the entry reports it (ResidentReaped.checkpointRequested). Returns false when the entry is not live.
   */
  armCheckpoint(key:string,nowMs:number):boolean {
    const entry=this.entries.get(key);
    if(!entry||entry.closed) return false;
    entry.checkpointRequestedAt=nowMs;
    return true;
  }
  info(key:string):ResidentInfo|undefined {
    const entry=this.entries.get(key);
    return entry?this.snapshot(entry):undefined;
  }
  /** The process of a live entry. */
  child(key:string):RunningProcess|undefined {return this.entries.get(key)?.child;}
  /**
   * Wait for the key-level lock and return its release function. The caller holds the lock from before ensure() until the turn ends,
   * so a second job on the same key cannot replace the process while the first turn runs. The reaper skips a key with a holder or a waiter.
   * The release function is safe to call more than once.
   */
  async lockKey(key:string):Promise<()=>void> {
    const previous=this.keyTails.get(key)??Promise.resolve();
    let open!:()=>void;
    const mine=new Promise<void>(resolve=>{open=resolve;});
    const tail=previous.then(()=>mine);
    this.keyTails.set(key,tail);
    this.keyHolders.set(key,(this.keyHolders.get(key)??0)+1);
    await previous;
    let released=false;
    return ()=>{
      if(released) return;
      released=true;
      const count=(this.keyHolders.get(key)??1)-1;
      if(count<=0) {this.keyHolders.delete(key);if(this.keyTails.get(key)===tail) this.keyTails.delete(key);}
      else this.keyHolders.set(key,count);
      open();
    };
  }
  /** True while a job holds the key lock or waits for it. */
  isKeyLocked(key:string):boolean {return (this.keyHolders.get(key)??0)>0;}
  /** The stderr text of a live entry (last 64 KB). */
  stderrTail(key:string):string {return this.entries.get(key)?.stderrTail.toString('utf8')??'';}

  onClosed(listener:(event:{key:string;reason:ResidentCloseReason})=>void):()=>void {
    this.closedListeners.add(listener);
    return ()=>{this.closedListeners.delete(listener);};
  }
  /** Listener for autonomous replies (a result that no LINEJS turn started). */
  onAutonomous(listener:(event:ResidentAutonomousReply)=>void):()=>void {
    this.autonomousListeners.add(listener);
    return ()=>{this.autonomousListeners.delete(listener);};
  }
  /** Listener for background sub-agents: started, ended, and interrupted (the process closed). A listener error is ignored. */
  onSubagent(listener:(event:ResidentSubagentEvent)=>void):()=>void {
    this.subagentListeners.add(listener);
    return ()=>{this.subagentListeners.delete(listener);};
  }
  private emitSubagent(event:ResidentSubagentEvent):void {
    for(const listener of [...this.subagentListeners]) {try {listener(event);} catch {/* Ignore. */}}
  }
  /** Track the background sub-agents of a process from its lines, also between turns. */
  private noteSubagent(entry:Entry,value:unknown):void {
    const event=claudeSubagentEvent(value);
    if(!event) return;
    if(event.type==='started') {
      const jobId=entry.currentJobId??entry.lastJobId;
      if(jobId===undefined||entry.subagents.has(event.taskId)) return;
      entry.subagents.set(event.taskId,jobId);
      this.emitSubagent({type:'started',key:entry.key,jobId,taskId:event.taskId,title:event.title,task:event.task});
      return;
    }
    const jobId=entry.subagents.get(event.taskId);
    if(jobId===undefined) return; // A background command, or a task of an earlier process.
    entry.subagents.delete(event.taskId);
    this.emitSubagent({type:'ended',key:entry.key,jobId,taskId:event.taskId,status:event.status,chars:event.chars,...(event.failureCode===undefined?{}:{failureCode:event.failureCode})});
  }
  /** Set the target check. The relay timer runs only while a target check is set. Without a target for a key, only the high-water mark moves. */
  setRelayTarget(hasTarget:((key:string)=>boolean)|undefined):void {
    this.relayTarget=hasTarget;
    if(hasTarget) this.startRelay();
    else this.stopRelay();
  }
  /** Listener for a spawn at the capacity limit when no entry can be reaped. */
  onCapacityExceeded(listener:(event:ResidentCapacityExceeded)=>void):()=>void {
    this.capacityListeners.add(listener);
    return ()=>{this.capacityListeners.delete(listener);};
  }
  onReaped(listener:(event:ResidentReaped)=>void):()=>void {
    this.reapedListeners.add(listener);
    return ()=>{this.reapedListeners.delete(listener);};
  }

  /**
   * Get the entry for a key, or start it. One entry for each key.
   * An entry with another argsHash, or a stale entry, is killed and removed first.
   * Returns fresh=true when this call started a new process.
   */
  ensure(key:string,argsHash:string,spawn:()=>RunningProcess,options:{cwd?:string;claudeConfigDir?:string;external?:boolean;pinned?:boolean}={}):{fresh:boolean} {
    const existing=this.entries.get(key);
    if(existing) {
      if(existing.argsHash===argsHash&&!existing.stale) return {fresh:false};
      this.close(existing,existing.stale?'stale':'replaced');
    }
    // A pinned entry takes no place of the capacity limit, so its spawn reaps no other entry.
    if(options.pinned!==true) this.makeRoom(key);
    const child=spawn();
    const time=this.now();
    const entry:Entry={
      key,argsHash,cwd:options.cwd,...(options.claudeConfigDir===undefined?{}:{claudeConfigDir:options.claudeConfigDir}),child,spawnedAt:time,lastActivity:time,lastTurnEvent:time,
      toolCallsInFlight:0,turnLocked:false,syncActive:false,currentJobId:undefined,lastJobId:undefined,subagents:new Map(),
      turnsCompleted:0,capturedSessionId:undefined,stale:false,
      stderrTail:Buffer.alloc(0),needsDrain:true,turn:null,lock:Promise.resolve(),pending:0,
      closed:false,exited:false,pinned:options.pinned===true,external:options.external===true,
      sawActivitySinceResult:false,originTaskNotification:false,resultSeq:0,relayQueue:[],relayHighWater:0,
      turnWritten:false,resultTaken:false,finalTaken:false,interruptRequested:false,steerPending:[],
    };
    this.entries.set(key,entry);
    if(entry.external) this.watchExternal(entry);
    else this.watch(entry);
    this.startReaper();
    this.startRelay();
    return {fresh:true};
  }

  /**
   * Get the entry for a key, or register a resident whose process the host does not read (AGY: one `agy acp` process with an open ACP
   * session). The host keeps the registry rules for it: key lock, idle reap, capacity, stale mark, reset, close listeners. It runs no turn
   * itself: the owner calls `beginExternalTurn` and `endExternalTurn`. When `process.exited` settles, the entry is removed with reason `ended`.
   */
  ensureExternal(key:string,argsHash:string,spawn:()=>{cancel():Promise<void>;exited:Promise<unknown>},options:{cwd?:string;pinned?:boolean}={}):{fresh:boolean} {
    return this.ensure(key,argsHash,()=>{
      const process=spawn();
      async function* nothing():AsyncGenerator<Uint8Array> {/* The host does not read this process. */}
      return {stdout:nothing(),stderr:nothing(),exited:process.exited.then(()=>({code:null,signal:null})),cancel:()=>process.cancel()};
    },{...options,external:true});
  }

  /** Mark the start of a turn of an external entry. False when the entry is gone or is not external. */
  beginExternalTurn(key:string,jobId:string):boolean {
    const entry=this.entries.get(key);
    if(!entry||entry.closed||!entry.external) return false;
    entry.turnLocked=true;
    entry.syncActive=true;
    entry.currentJobId=jobId;
    entry.lastJobId=jobId;
    entry.toolCallsInFlight=0;
    entry.lastActivity=this.now();
    return true;
  }
  /** Mark the end of a turn of an external entry. `completed` counts the turn for the checkpoint and slim counts. */
  endExternalTurn(key:string,completed:boolean):void {
    const entry=this.entries.get(key);
    if(!entry||!entry.external) return;
    entry.turnLocked=false;
    entry.syncActive=false;
    entry.currentJobId=undefined;
    entry.toolCallsInFlight=0;
    entry.lastActivity=this.now();
    if(completed) entry.turnsCompleted++;
  }
  /** Record agent activity of an external entry, so the idle reaper counts from now. */
  touchExternal(key:string):void {
    const entry=this.entries.get(key);
    if(entry?.external) entry.lastActivity=this.now();
  }
  /** Store the agent session id of an external entry (the reap event reports it). */
  setCapturedSessionId(key:string,sessionId:string):void {
    const entry=this.entries.get(key);
    if(entry?.external) entry.capturedSessionId=sessionId;
  }

  /**
   * Keep the live entries below the limit before a spawn. Reap the entry with the oldest lastActivity that is not busy
   * (same rule as reapIdle: skip a turn-locked entry, an entry with pending turns, and a key that is locked or waited for).
   * The close reason is 'idle' and the reaped listeners run, so Auto-Slim and the MCP release still run.
   * If no entry can be reaped, the spawn still happens and the capacity listeners run.
   */
  private makeRoom(spawnKey:string):void {
    while(this.unpinnedCount()>=this.maxResidents) {
      const victim=this.oldestIdle(spawnKey);
      if(victim===undefined) {
        const event:ResidentCapacityExceeded={key:spawnKey,live:this.unpinnedCount(),max:this.maxResidents};
        for(const listener of [...this.capacityListeners]) {try {listener(event);} catch {/* Ignore. */}}
        return;
      }
      this.close(victim,'idle',true);
    }
  }

  /** The live entries that count toward the capacity limit (a pinned entry does not). */
  private unpinnedCount():number {
    let count=0;
    for(const entry of this.entries.values()) if(!entry.pinned) count++;
    return count;
  }

  /** The entry with the oldest lastActivity that is not busy. Skips the entry of skipKey and a pinned entry (a stale pinned entry is not skipped). */
  private oldestIdle(skipKey:string|undefined):Entry|undefined {
    let victim:Entry|undefined;
    for(const entry of this.entries.values()) {
      if(entry.key===skipKey) continue;
      if(entry.pinned&&!entry.stale) continue;
      if(entry.turnLocked||entry.pending>0||this.isKeyLocked(entry.key)) continue;
      // An entry with open sub-agents stays: closing it would end the sub-agents without a result.
      if(entry.subagents.size>0) continue;
      if(victim===undefined||entry.lastActivity<victim.lastActivity) victim=entry;
    }
    return victim;
  }

  /** Change the tool call counter of the entry that runs this job. A counter above 0 keeps the turn alive. */
  noteToolActivity(jobId:string,delta:1|-1):void {
    for(const entry of this.entries.values()) {
      if(entry.currentJobId===jobId) {
        entry.toolCallsInFlight=Math.max(0,entry.toolCallsInFlight+delta);
        return;
      }
    }
  }
  /** Kill and remove one entry. */
  reset(key:string):void {
    const entry=this.entries.get(key);
    if(entry) this.close(entry,'reset');
  }
  /** Kill and remove each entry that the predicate accepts. Returns the number of entries. */
  resetWhere(predicate:(key:string,info:ResidentInfo)=>boolean):number {
    let count=0;
    for(const entry of [...this.entries.values()]) {
      if(predicate(entry.key,this.snapshot(entry))) {this.close(entry,'reset');count++;}
    }
    return count;
  }
  /** For each entry that the predicate accepts: mark it stale when a turn or a key lock is active, else remove it now. Returns the number of entries. */
  markStaleWhere(predicate:(key:string,info:ResidentInfo)=>boolean):number {
    let count=0;
    for(const entry of [...this.entries.values()]) {
      if(!predicate(entry.key,this.snapshot(entry))) continue;
      count++;
      if(entry.turnLocked||entry.pending>0||this.isKeyLocked(entry.key)) entry.stale=true;
      else this.close(entry,'stale');
    }
    return count;
  }
  /** Stop the reaper timer. Kill and remove all entries. */
  closeAll():void {
    this.stopReaper();
    this.stopRelay();
    for(const entry of [...this.entries.values()]) this.close(entry,'closed');
  }

  /**
   * Write a user line (with the uuid) into the running turn of this job. The CLI reads it at the next tool boundary.
   * 'accepted': written; the echo of the uuid comes as a `steer_echo` event of runTurn. 'too_late': no running turn of this job, the first
   * user line of the turn is not written yet, or a `result` of the turn is already taken or queued unread. 'unsupported': no live process.
   */
  steer(key:string,jobId:string,text:string,uuid:string):ResidentSteerResult {
    const entry=this.entries.get(key);
    if(!entry||entry.closed||entry.exited||!entry.child.write) return 'unsupported';
    const turn=entry.turn;
    if(!turn||entry.currentJobId!==jobId||!entry.turnWritten||entry.resultTaken||turn.boxes.some(box=>claudeResultOf(box.value)!==undefined)) return 'too_late';
    try {entry.child.write(claudeUserTurnLine(text,uuid));} catch {return 'unsupported';}
    entry.steerPending.push(uuid);
    return 'accepted';
  }
  /**
   * Write the interrupt control request while this job runs a turn. The turn then ends with reason 'interrupted' at the `error_during_execution`
   * result, and the process stays. Returns false when the job runs no turn on a live process.
   */
  interrupt(key:string,jobId:string):boolean {
    const entry=this.entries.get(key);
    if(!entry||entry.closed||entry.exited||!entry.child.write) return false;
    if(!entry.turn||entry.currentJobId!==jobId||!entry.turnWritten||entry.finalTaken) return false;
    try {entry.child.write(interruptRequestLine(randomUUID()));} catch {return false;}
    entry.interruptRequested=true;
    return true;
  }

  /**
   * Run one turn. Yields each stdout line of this turn, then exactly one `end` event.
   * 'result': an accepted result line (yielded before the end). 'stalled' and 'timeout': the turn ends and the
   * process stays, the same as CliTalkAgent run_turn (stream_json_host.rs:537-556); the caller resets the entry.
   * 'ended': the process ended, or the entry was closed. 'cancelled': cancelled() was true; the process is killed.
   */
  async *runTurn(request:ResidentTurnRequest):AsyncGenerator<ResidentTurnEvent,void,undefined> {
    const entry=this.entries.get(request.key);
    if(!entry||entry.closed) {yield {type:'end',reason:'ended'};return;}
    entry.pending++;
    const previous=entry.lock;
    let release!:()=>void;
    entry.lock=new Promise<void>(resolve=>{release=resolve;});
    await previous;
    entry.pending--;
    try {
      if(entry.closed) {yield {type:'end',reason:'ended',stderrTail:this.tail(entry)};return;}
      entry.turnLocked=true;
      entry.syncActive=true;
      entry.currentJobId=request.jobId;
      entry.lastJobId=request.jobId;
      entry.toolCallsInFlight=0;
      entry.turnWritten=false;entry.resultTaken=false;entry.finalTaken=false;entry.interruptRequested=false;entry.steerPending=[];
      entry.lastActivity=this.now();
      const queue:TurnQueue={boxes:[],wake:null};
      entry.turn=queue;
      if(entry.needsDrain) {
        entry.needsDrain=false;
        const early=await this.drain(entry,queue,request);
        if(early) {yield early;return;}
      }
      queue.boxes.length=0;
      try {
        if(!entry.child.write) throw new Error('Process stdin is not available');
        entry.child.write(claudeUserTurnLine(request.message));
      } catch {
        // CliTalkAgent returns the write error. Here the entry is removed, because a process with a closed stdin cannot serve a turn.
        this.close(entry,'ended');
        yield {type:'end',reason:'ended',stderrTail:this.tail(entry)};
        return;
      }
      entry.turnWritten=true;
      entry.lastTurnEvent=this.now();
      const deadline=this.now()+request.timeoutMs;
      const poll=request.stallMs>0&&request.stallMs<RESIDENT_POLL_MS?Math.max(1,request.stallMs):RESIDENT_POLL_MS;
      let sawActivity=false;
      for(;;) {
        if(request.cancelled()) {
          this.close(entry,'cancelled');
          yield {type:'end',reason:'cancelled'};
          return;
        }
        const time=this.now();
        if(entry.toolCallsInFlight>0) entry.lastTurnEvent=time;
        if(request.stallMs>0&&time-entry.lastTurnEvent>=request.stallMs) {
          yield {type:'end',reason:'stalled',stalledMs:time-entry.lastTurnEvent,...(entry.steerPending.length?{unechoedSteers:[...entry.steerPending]}:{})};
          return;
        }
        const remaining=deadline-time;
        if(remaining<=0) {yield {type:'end',reason:'timeout',...(entry.steerPending.length?{unechoedSteers:[...entry.steerPending]}:{})};return;}
        const box=queue.boxes.shift();
        if(box) {
          entry.lastTurnEvent=this.now();
          const echoed=entry.steerPending.find(uuid=>isUserEcho(box.value,uuid));
          if(echoed!==undefined) {
            entry.steerPending=entry.steerPending.filter(uuid=>uuid!==echoed);
            yield {type:'steer_echo',uuid:echoed};
            continue;
          }
          if(claudeIsTurnActivity(box.value)) sawActivity=true;
          const result=claudeResultOf(box.value);
          if(result&&!sawActivity&&!result.isError) continue; // A result before any turn activity is an old result (stream_json_host.rs:622-626).
          if(result&&entry.interruptRequested&&result.isError&&result.subtype==='error_during_execution') {
            // The interrupt ended the turn. It is no failure and the process stays.
            entry.resultTaken=true;entry.finalTaken=true;
            yield {type:'end',reason:'interrupted'};
            return;
          }
          if(result&&!result.isError&&entry.steerPending.length>0) {
            // A steer had no echo before this result: the CLI opens a second turn for it. This result is a segment; the turn goes on.
            entry.resultTaken=true; // A second steer is too late. interrupt() still works in CLI turn #2.
            entry.turnsCompleted++; // A segment is a finished CLI turn: the checkpoint and slim turn counts measure CLI turns.
            yield {type:'segment_result',value:box.value};
            sawActivity=false;
            continue;
          }
          if(result) {entry.resultTaken=true;entry.finalTaken=true;}
          yield {type:'line',value:box.value};
          if(result) {
            if(!result.isError) entry.turnsCompleted++;
            yield {type:'end',reason:'result'};
            return;
          }
          continue;
        }
        if(entry.closed) {yield {type:'end',reason:'ended',stderrTail:this.tail(entry)};return;}
        await this.waitSignal(queue,Math.min(remaining,poll));
      }
    } finally {
      entry.turn=null;
      entry.turnLocked=false;
      entry.syncActive=false;
      entry.currentJobId=undefined;
      entry.toolCallsInFlight=0;
      entry.turnWritten=false;entry.resultTaken=false;entry.finalTaken=false;entry.interruptRequested=false;entry.steerPending=[];
      release();
    }
  }

  private tail(entry:Entry):string {return entry.stderrTail.toString('utf8');}
  private snapshot(entry:Entry):ResidentInfo {
    return {
      key:entry.key,argsHash:entry.argsHash,cwd:entry.cwd,spawnedAt:entry.spawnedAt,lastActivity:entry.lastActivity,
      turnsCompleted:entry.turnsCompleted,capturedSessionId:entry.capturedSessionId,turnLocked:entry.turnLocked,
      stale:entry.stale,toolCallsInFlight:entry.toolCallsInFlight,currentJobId:entry.currentJobId,openSubagents:entry.subagents.size,pinned:entry.pinned,
    };
  }

  /** Wait until a line arrives, the entry closes, or ms pass. The caller checks the queue again. */
  private waitSignal(queue:TurnQueue,ms:number):Promise<void> {
    return new Promise<void>(resolve=>{
      let handle:unknown;
      const done=()=>{this.timers.clearTimeout(handle);queue.wake=null;resolve();};
      handle=this.timers.setTimeout(done,ms);
      queue.wake=done;
    });
  }

  /** Fresh drain: wait for 300 ms with no line, 2 s at most. The lines are dropped. Returns an end event if the turn must end. */
  private async drain(entry:Entry,queue:TurnQueue,request:ResidentTurnRequest):Promise<ResidentTurnEvent|undefined> {
    const cap=this.now()+RESIDENT_DRAIN_MAX_MS;
    while(this.now()<cap) {
      if(request.cancelled()) {this.close(entry,'cancelled');return {type:'end',reason:'cancelled'};}
      if(entry.closed) return {type:'end',reason:'ended',stderrTail:this.tail(entry)};
      if(queue.boxes.length>0) {queue.boxes.length=0;continue;}
      await this.waitSignal(queue,Math.max(1,Math.min(RESIDENT_DRAIN_QUIET_MS,cap-this.now())));
      if(queue.boxes.length===0&&!entry.closed) break; // 300 ms with no line
    }
    queue.boxes.length=0;
    return undefined;
  }

  private onLine(entry:Entry,value:unknown):void {
    entry.lastActivity=this.now();
    const data=asObject(value);
    const sessionId=asIdentifier(data?.session_id)??asIdentifier(data?.sessionId);
    if(sessionId) entry.capturedSessionId=sessionId;
    if(this.sink) {
      try {this.sink({key:entry.key,value,syncActive:entry.syncActive});} catch {/* A sink error never stops the reader. */}
    }
    this.noteRelaySignals(entry,value);
    this.noteSubagent(entry,value);
    const turn=entry.turn;
    if(turn) {
      turn.boxes.push({value});
      turn.wake?.();
    }
  }

  /** CliTalkAgent sink: collect the relay signals of each line. It runs for every line, also between turns. */
  private noteRelaySignals(entry:Entry,value:unknown):void {
    if(claudeIsTurnActivity(value)) entry.sawActivitySinceResult=true;
    if(claudeIsTaskNotification(value)) entry.originTaskNotification=true;
    if(!claudeResultOf(value)) return;
    entry.resultSeq++;
    const raw=asObject(value)?.result;
    const item:RelayItem={
      seq:entry.resultSeq,text:typeof raw==='string'?raw:'',
      syncActiveAtEmit:entry.syncActive,sawActivity:entry.sawActivitySinceResult,
      withinGrace:this.now()-entry.spawnedAt<RELAY_SPAWN_GRACE_MS,originTaskNotification:entry.originTaskNotification,
    };
    entry.sawActivitySinceResult=false;
    entry.originTaskNotification=false;
    entry.relayQueue.push(item);
    if(entry.relayQueue.length>MAX_RELAY_QUEUE) entry.relayQueue.splice(0,entry.relayQueue.length-MAX_RELAY_QUEUE);
  }

  private startRelay():void {
    if(this.relayHandle!==undefined||!this.relayTarget) return;
    this.relayHandle=this.timers.setInterval(()=>this.relayScan(),RELAY_POLL_MS);
  }
  private stopRelay():void {
    if(this.relayHandle===undefined) return;
    this.timers.clearInterval(this.relayHandle);
    this.relayHandle=undefined;
  }
  /** One relay scan (public for tests). CliTalkAgent relay_autonomous_replies and take_relay_texts. */
  relayScan():void {
    const hasTargetOf=this.relayTarget;
    if(!hasTargetOf) return;
    for(const entry of [...this.entries.values()]) {
      if(entry.relayQueue.length===0) continue;
      let hasTarget=false;
      try {hasTarget=hasTargetOf(entry.key);} catch {/* A target check error means no target. */}
      const items=entry.relayQueue;
      entry.relayQueue=[];
      const plan=planRelay(items,hasTarget,entry.relayHighWater,entry.syncActive);
      entry.relayHighWater=plan.highWater;
      // Deferred items go back to the front of the queue. A line that came in later has a larger seq.
      if(plan.deferred.length>0) entry.relayQueue=[...plan.deferred,...entry.relayQueue];
      if(plan.deliver.length===0) continue;
      for(const listener of [...this.autonomousListeners]) {try {listener({key:entry.key,texts:plan.deliver});} catch {/* Ignore. */}}
    }
  }

  /** One stdout reader and one stderr reader for the whole life of the process. */
  private watch(entry:Entry):void {
    const reader=(async()=>{
      try {for await(const value of parseJsonl(entry.child.stdout)) this.onLine(entry,value);} catch {/* A broken pipe is the end of the process. */}
    })();
    const errorReader=(async()=>{
      try {
        for await(const chunk of entry.child.stderr) {
          const joined=Buffer.concat([entry.stderrTail,Buffer.from(chunk)]);
          entry.stderrTail=joined.length>RESIDENT_STDERR_TAIL_BYTES?joined.subarray(joined.length-RESIDENT_STDERR_TAIL_BYTES):joined;
        }
      } catch {/* Ignore. */}
    })();
    const exited=entry.child.exited.then(()=>{entry.exited=true;},()=>{entry.exited=true;});
    void Promise.race([exited,reader]).then(async()=>{
      // Give the pipes a short time to deliver the last output.
      await new Promise<void>(resolve=>{
        const handle=this.timers.setTimeout(resolve,PIPE_GRACE_MS);
        void Promise.all([reader,errorReader,exited]).then(()=>{this.timers.clearTimeout(handle);resolve();});
      });
      // A process that ended while no turn runs is removed too. CliTalkAgent keeps a dead entry (known defect).
      this.close(entry,'ended');
    });
  }

  /** An external entry has no readers: it ends when its process has exited. */
  private watchExternal(entry:Entry):void {
    void entry.child.exited.then(()=>{entry.exited=true;this.close(entry,'ended');},()=>{entry.exited=true;this.close(entry,'ended');});
  }

  /** Remove the entry, kill the process, wake the turn, call the listeners. */
  private close(entry:Entry,reason:ResidentCloseReason,reaped=false):void {
    if(entry.closed) return;
    entry.closed=true;
    if(this.entries.get(entry.key)===entry) this.entries.delete(entry.key);
    if(!entry.exited) {
      entry.exited=true;
      void entry.child.cancel().catch(()=>{});
    }
    entry.turn?.wake?.();
    if(entry.subagents.size>0) {
      const jobIds=[...new Set(entry.subagents.values())];
      entry.subagents.clear();
      this.emitSubagent({type:'interrupted',key:entry.key,jobIds});
    }
    if(reaped) {
      const event:ResidentReaped={key:entry.key,turnsCompleted:entry.turnsCompleted,capturedSessionId:entry.capturedSessionId,cwd:entry.cwd,...(entry.claudeConfigDir===undefined?{}:{claudeConfigDir:entry.claudeConfigDir}),
        ...(entry.checkpointRequestedAt===undefined?{}:{checkpointRequested:entry.checkpointRequestedAt})};
      for(const listener of [...this.reapedListeners]) {try {listener(event);} catch {/* Ignore. */}}
    }
    for(const listener of [...this.closedListeners]) {try {listener({key:entry.key,reason});} catch {/* Ignore. */}}
  }

  private startReaper():void {
    if(this.reaperHandle!==undefined) return;
    // The first scan comes after one interval (stream_json_host.rs:1322-1329).
    this.reaperHandle=this.timers.setInterval(()=>this.reapIdle(),this.reapIntervalMs);
  }
  private stopReaper():void {
    if(this.reaperHandle===undefined) return;
    this.timers.clearInterval(this.reaperHandle);
    this.reaperHandle=undefined;
  }
  /** One scan (public for tests). try_reap_if_idle (stream_json_host.rs:794-820): skip a locked entry, check again, then remove. */
  reapIdle():void {
    for(const entry of [...this.entries.values()]) {
      // A pinned entry (resident schedule) is never reaped for idle time. It is reaped like any entry once it is stale.
      if(entry.pinned&&!entry.stale) continue;
      if(this.now()-entry.lastActivity<this.idleMs) continue;
      if(entry.turnLocked||entry.pending>0||this.isKeyLocked(entry.key)) continue;
      // An entry with open sub-agents stays (the idle reap never ends a sub-agent without a result).
      if(entry.subagents.size>0) continue;
      if(this.now()-entry.lastActivity<this.idleMs) continue;
      this.close(entry,'idle',true);
    }
  }
}
