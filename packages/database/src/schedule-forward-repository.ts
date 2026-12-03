import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { SENDER_NAME_SQL, PEER_CONTACT_JOIN, SENDER_CONTACT_JOIN } from './name-resolution.js';
import { captureRuleTodoSafely } from './todo-repository.js';
import { resolveAccountRefs, toAccountRefs } from './account-ref.js';
import { matchesScheduleForward, redactSensitiveString, scheduleForwardActions, type AgentScheduleForwardTask, type AgentScheduleSendTarget } from '@line-agent/contracts';

type Queryable = Pick<PoolClient, 'query'>;
export interface ForwardSource { accountId: string; chatType: string; chatId: string; messageId: string; attachmentOrder?:readonly string[];
  /** True when the caller is projecting an EXTERNAL_MONITOR observation; its provenance row is written after capture. */
  externalMonitor?:boolean }
export interface ForwardPart extends ForwardSource {
  workId: string; runId: string; partIndex: number; kind: 'text' | 'image' | 'file' | 'unsupported'; text: string | null;
  attachmentId: string | null; filename: string | null; state: string; target: AgentScheduleSendTarget;
}

export interface ForwardNotification { workId:string; runId:string; scheduleId:string; title:string; accountId:string; chatType:string; chatId:string;
  messageId:string; sourceTitle:string; senderName:string; text:string; attachmentKinds:string[]; occurredAt:Date }
export interface ForwardAgentDispatch { workId:string; runId:string; scheduleId:string; title:string; matchMode:string; scheduledFor:Date; provider:string;
  agent:{prompt:string;target:AgentScheduleSendTarget}; accountId:string; chatType:string; chatId:string; messageId:string; senderId:string; senderName:string; sourceTitle:string; externalAccountScope:string[]|null }
/** A photo text work row that waits for OCR. `keywords` and `verifyUnclear` come from the rule of the captured revision. */
export interface ForwardOcrWork { workId:string; runId:string; scheduleId:string; accountId:string; chatType:string; chatId:string; messageId:string;
  senderName:string; sourceTitle:string; createdAt:Date; occurredAt:Date; keywords:string[]; verifyUnclear:boolean }
export interface ForwardOcrImage { attachmentId:string; name:string|null; status:string; relativePath:string|null }
/** The result of the OCR step of one work row. `detail` is a list of keywords or a code, never photo text. */
export type ForwardOcrOutcome =
  | {state:'hit';keywords:string[];images:ReadonlyArray<{attachmentId:string;name:string|null}>;text:string}
  | {state:'unclear';keywords:string[]}
  | {state:'miss'}
  | {state:'unavailable';detail:string;text:string};
export interface ForwardRunMessage { text:string; kind:string; occurredAt:Date; attachments:Array<{kind:string;name:string|null;status:string}> }
export interface ForwardRunWork { workId:string; runId:string; accountId:string; chatType:string; chatId:string; messageId:string; senderId:string; senderName:string; sourceTitle:string;
  /** Photo text rules: the near keywords of the OCR, joined by commas; null for another rule or when there is none. */
  ocrDetail?:string|null }

/** Snapshot only authority, never credentials or native message payloads. */
async function authority(client: Queryable, accountId: string): Promise<Record<string, unknown> | null> {
  const result = await client.query<{ snapshot: Record<string, unknown> }>(`SELECT jsonb_build_object(
    'account',a.account_id,'role',a.product_role,'modeRevision',a.mode_revision,'ownMid',a.own_mid,
    'source',s.source_id,'generation',s.generation,'binding',s.admin_binding_mid,'bindingVersion',s.admin_binding_version,
    'control',ctl.control_epoch,'admin',admin.user_id,'adminVersion',av.version) snapshot
    FROM line_accounts a JOIN line_account_sources s ON s.account_id=a.account_id AND s.source_id=a.selected_source_id
      AND s.generation=a.selected_source_generation JOIN account_control ctl ON ctl.singleton=true
    LEFT JOIN line_accounts agent ON agent.product_role='AGENT'
    LEFT JOIN account_administrators admin ON admin.agent_role='AGENT' AND agent.account_id IS NOT NULL AND admin.role='PRIMARY_ADMIN'
    LEFT JOIN account_administrator_versions av ON av.agent_role='AGENT' AND agent.account_id IS NOT NULL
    WHERE a.account_id=$1 AND a.mode<>'PAUSED' AND a.product_role IN ('AGENT','PRIMARY_ADMIN')
      AND a.source_transition_state='STABLE' AND s.state='ACTIVE' AND a.own_mid=s.verified_account_mid
      AND (a.connection_mode='SYSTEM_LOGIN' OR (a.connection_mode='EXTERNAL_MONITOR' AND s.read_capability
        AND s.admin_binding_mid=admin.user_id AND s.admin_binding_version::bigint=av.version
        AND a.own_mid=s.admin_binding_mid))`, [accountId]);
  return result.rows[0]?.snapshot ?? null;
}

/** Single-line, at most 100 UTF-16 units without splitting a surrogate pair, redacted. */
function cleanSenderName(value:string|null|undefined):string {
  let name=(value??'').replace(/[\r\n\t]+/g,' ').trim();
  if(name.length>100) name=name.slice(0,/[\uD800-\uDBFF]/.test(name[99]!)?99:100);
  return redactSensitiveString(name).trim();
}
/** Chat-view name on the source account, else the rule label, else the sender id. */
function forwardSenderName(resolved:string|null,label:string|undefined,senderId:string):string {
  return [resolved,label,senderId].map(cleanSenderName).find((name)=>name.length>0) ?? '';
}

const EXTERNAL_UNAVAILABLE='EXTERNAL_SOURCE_DOWNLOAD_UNAVAILABLE';
/** A waiting part of an EXTERNAL_MONITOR attachment fails with EXTERNAL_UNAVAILABLE when the download bridge has not made it ready in this time. */
export const EXTERNAL_WAIT_MINUTES=10;
const KIND_LABELS:ReadonlyArray<readonly [string,string]>=[['image','圖片'],['video','影片'],['audio','語音'],['file','檔案']];
/** One notice for all attachments that cannot be forwarded, grouped by kind in order of first appearance. */
export function forwardNotice(kinds:readonly string[]):string {
  const counts=new Map<string,number>();
  for(const kind of kinds) {
    const label=KIND_LABELS.find(([key])=>key===kind)?.[1]??'檔案';
    counts.set(label,(counts.get(label)??0)+1);
  }
  return [...counts].map(([label,count])=>`[${count>1?`${label}×${count}`:label}]`).join(' ');
}

/** Called only inside a fresh, authorized ingress transaction after original attachment projection. */
export async function captureScheduleForward(client: Queryable, source: ForwardSource, originalText?:string|null): Promise<number> {
  if(!(await client.query("SELECT 1 FROM agent_schedules WHERE enabled AND task->>'type'='message_forward' LIMIT 1")).rowCount) return 0;
  const message = (await client.query<{ text: string; sender: string; own_mid: string; agent_mid: string;
    kind: string; occurred_at: Date; title: string; name: string | null; mention_ids: unknown; admin_mid: string | null }>(`SELECT COALESCE(m.text_content,'') text,m.sender_id sender,
      la.own_mid,(SELECT own_mid FROM line_accounts WHERE product_role='AGENT') agent_mid,m.kind,m.occurred_at,m.mention_ids,
      (SELECT admin.user_id FROM account_administrators admin
        WHERE admin.agent_role='AGENT' AND admin.role='PRIMARY_ADMIN' LIMIT 1) admin_mid,
      COALESCE(c.title,'') title,${SENDER_NAME_SQL} name FROM messages m
      JOIN line_accounts la ON la.account_id=m.account_id JOIN conversations c ON c.account_id=m.account_id AND c.chat_type=m.chat_type AND c.chat_id=m.chat_id
      LEFT JOIN conversation_members cm ON cm.account_id=m.account_id AND cm.chat_type=m.chat_type AND cm.chat_id=m.chat_id AND cm.member_id=m.sender_id
      ${SENDER_CONTACT_JOIN}
      ${PEER_CONTACT_JOIN}
      WHERE m.account_id=$1 AND m.chat_type=$2 AND m.chat_id=$3 AND m.message_id=$4
        AND COALESCE(m.content->>'type','')<>'unsent' AND NOT(m.raw ? 'sourceDeleted')`,
  [source.accountId,source.chatType,source.chatId,source.messageId])).rows[0];
  if (!message || !message.sender || message.sender===message.agent_mid) return 0;
  if(originalText!==undefined) message.text=originalText??'';
  const snapshot = await authority(client,source.accountId);
  if (!snapshot) return 0;
  const logicalChat = source.chatType==='direct' ? [message.own_mid,source.chatId].sort().join(':') : `${source.chatType}:${source.chatId}`;
  const logicalMessage = JSON.stringify([logicalChat,source.messageId]);
  // mention_ids is written before this function runs on both ingress paths (system login INSERT, External Monitor upsert).
  const mentionIds=Array.isArray(message.mention_ids) ? message.mention_ids.filter((id):id is string=>typeof id==='string') : [];
  const candidates=[{accountId:source.accountId,chatType:source.chatType,chatId:source.chatId}];
  const agent=(await client.query<{account_id:string}>("SELECT account_id FROM line_accounts WHERE product_role='AGENT' AND mode<>'PAUSED'")).rows[0];
  if(agent && agent.account_id!==source.accountId) {
    const direct=source.chatType==='direct' && source.chatId===message.agent_mid;
    const group=['group','room'].includes(source.chatType) && (await client.query(`SELECT 1 FROM conversation_members
      WHERE account_id=$1 AND chat_type=$2 AND chat_id=$3 AND member_id=$4`,[agent.account_id,source.chatType,source.chatId,message.agent_mid])).rowCount===1;
    if(direct || group) candidates.push({accountId:agent.account_id,chatType:source.chatType,chatId:direct?message.own_mid:source.chatId});
  }
  const candidateRefs=await toAccountRefs(client,candidates.map((candidate)=>candidate.accountId));
  const rules = await client.query<{ schedule_id: string; rule_revision: string; targets:Array<{accountId:string;chatType:string;chatId:string;title?:string}>; task: AgentScheduleForwardTask; delivery: { mode: string; target?: AgentScheduleSendTarget } }>(
    `SELECT schedule_id,rule_revision,targets,task,delivery FROM agent_schedules WHERE enabled AND task->>'type'='message_forward'
      AND receipt_baseline_at<=$1 ORDER BY schedule_id LIMIT 50 FOR UPDATE`, [message.occurred_at]);
  let captured=0;
  for (const rule of rules.rows) {
    const actions=scheduleForwardActions(rule.task);
    const otherActions=actions.forward || actions.notify || actions.agent!==null;
    if(!otherActions && !actions.todo) continue;
    // Empty targets: every readable chat of the AGENT and PRIMARY_ADMIN accounts; the source chat itself is the selected source.
    // A stored target and the sender name an account reference. A candidate holds a live id, so it is converted to its reference first.
    const refOf=(accountId:string)=>candidateRefs.get(accountId) ?? accountId;
    const matches=(accountId:string)=>(accountId!==source.accountId || message.sender!==message.own_mid)
      && matchesScheduleForward(rule.task,{accountId:refOf(accountId),senderId:message.sender,text:message.text,kind:message.kind,mentionIds,adminMid:message.admin_mid});
    // The selected source keeps the live account id of the candidate (the work row is a LINE account layer record).
    const selected:{accountId:string;chatType:string;chatId:string;title?:string}|undefined=rule.targets.length===0
      ? (matches(candidates[0]!.accountId) ? candidates[0] : undefined)
      : (()=>{
        for(const target of rule.targets) {
          const candidate=candidates.find((item)=>refOf(item.accountId)===target.accountId && item.chatType===target.chatType && item.chatId===target.chatId);
          if(candidate && matches(candidate.accountId)) return {...candidate,...(target.title===undefined?{}:{title:target.title})};
        }
        return undefined;
      })();
    if(!selected) continue;
    // Group todo list: one todo for the message. Under a SAVEPOINT; the messages of the Primary Admin never become todos.
    if(actions.todo && (!message.admin_mid || message.sender!==message.admin_mid)) await captureRuleTodoSafely(client,{ accountId:source.accountId,chatType:source.chatType,
      chatId:source.chatId,messageId:source.messageId,senderId:message.sender,text:message.text,kind:message.kind,scheduleId:rule.schedule_id });
    if(!otherActions) continue;
    const target=rule.delivery.target;
    if (actions.forward && target && target.chatType===source.chatType && ((source.chatType!=='direct' && target.chatId===source.chatId) || (source.chatType==='direct'
      && [message.own_mid,source.chatId].includes(message.agent_mid) && [message.own_mid,source.chatId].includes(target.chatId)))) continue;
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,72))',[`${rule.schedule_id}:${logicalMessage}`]);
    if ((await client.query('SELECT 1 FROM agent_schedule_forward_work WHERE schedule_id=$1 AND revision=$2 AND logical_message=$3',
      [rule.schedule_id,rule.rule_revision,logicalMessage])).rowCount) continue;
    const senderName=forwardSenderName(message.name,rule.task.sender?.label,message.sender);
    const runId=randomUUID(), workId=randomUUID();
    const photoText=rule.task.match.mode==='image_text';
    await client.query(`INSERT INTO agent_schedule_runs(run_id,schedule_id,scheduled_for,outcome) VALUES($1,$2,clock_timestamp(),'submitting')`,[runId,rule.schedule_id]);
    await client.query(`INSERT INTO agent_schedule_forward_work(work_id,schedule_id,revision,logical_message,account_id,chat_type,chat_id,message_id,sender_id,sender_name,source_title,authority,run_id,selected_source,notify_state,agent_state,ocr_state)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14::jsonb,$15,$16,$17)`,
    [workId,rule.schedule_id,rule.rule_revision,logicalMessage,source.accountId,source.chatType,source.chatId,source.messageId,message.sender,senderName,redactSensitiveString(selected.title||message.title),JSON.stringify(snapshot),runId,
      JSON.stringify({...selected,ownMid:selected.accountId===source.accountId?message.own_mid:message.agent_mid}),
      photoText?null:actions.notify?'pending':null,photoText?null:actions.agent?'pending':null,photoText?'pending':null]);
    if(photoText) {
      // The photo text processor reads the photo later and inserts the parts, the notice and the Agent copy.
      await client.query(`UPDATE agent_schedules SET last_fire_at=(SELECT scheduled_for FROM agent_schedule_runs WHERE run_id=$2),last_outcome='submitting' WHERE schedule_id=$1`,[rule.schedule_id,runId]);
      captured++;
      continue;
    }
    if(!actions.forward) {
      await client.query(`UPDATE agent_schedules SET last_fire_at=(SELECT scheduled_for FROM agent_schedule_runs WHERE run_id=$2),last_outcome='submitting' WHERE schedule_id=$1`,[rule.schedule_id,runId]);
      captured++;
      continue;
    }
    const attachments=await client.query<{ attachment_id:string;kind:string;name:string|null }>(`SELECT attachment_id,kind,name FROM attachments
      WHERE account_id=$1 AND chat_type=$2 AND chat_id=$3 AND message_id=$4 ORDER BY array_position($5::text[],external_attachment_id),created_at,attachment_id LIMIT 20`,[source.accountId,source.chatType,source.chatId,source.messageId,source.attachmentOrder??[]]);
    // Every attachment waits for its download. An EXTERNAL_MONITOR attachment is downloaded by the official download bridge; settle() fails
    // such a part after EXTERNAL_WAIT_MINUTES when the attachment is still not ready.
    // The sender name leads the first text part; a text-less media message gets a name-only part before its attachments.
    const forwardText=message.text.length>0 ? `${senderName}: ${message.text}` : attachments.rowCount ? `${senderName}:` : '';
    let index=0;
    // One persisted part is one physical text send; concatenating these chunks preserves every original code unit.
    for (let start=0;start<forwardText.length;) {
      let end=Math.min(start+4900,forwardText.length);
      if(end<forwardText.length && /[\uD800-\uDBFF]/.test(forwardText[end-1]!)) end--;
      await client.query(`INSERT INTO agent_schedule_forward_parts(work_id,part_index,kind,text,state) VALUES($1,$2,'text',$3,'pending')`,[workId,index++,forwardText.slice(start,end)]);
      start=end;
      if(index>=80) break;
    }
    for(const attachment of attachments.rows) await client.query(`INSERT INTO agent_schedule_forward_parts(work_id,part_index,kind,attachment_id,filename,state)
      VALUES($1,$2,$3,$4,$5,'waiting')`,[workId,index++,attachment.kind==='image'?'image':'file',attachment.attachment_id,attachment.name]);
    if(index===0 || (!attachments.rowCount && message.kind!=='text')) await client.query(`INSERT INTO agent_schedule_forward_parts(work_id,part_index,kind,state,error_code)
      VALUES($1,$2,'unsupported','failed','unsupported_content')`,[workId,index++]);
    await client.query(`UPDATE agent_schedules SET last_fire_at=(SELECT scheduled_for FROM agent_schedule_runs WHERE run_id=$2),last_outcome='submitting' WHERE schedule_id=$1`,[rule.schedule_id,runId]);
    captured++;
  }
  return captured;
}

export class ScheduleForwardRepository {
  constructor(private readonly pool:Pool) {}
  async recover():Promise<void> {
    await this.pool.query(`UPDATE agent_schedule_forward_parts SET state='unknown',error_code='send_unknown' WHERE state='sending'`);
    await this.expireStale();
    await this.settle();
  }
  async pending():Promise<ForwardPart[]> {
    const result=await this.pool.query(`SELECT w.work_id AS "workId",w.run_id AS "runId",w.account_id AS "accountId",w.chat_type AS "chatType",
      w.chat_id AS "chatId",w.message_id AS "messageId",p.part_index AS "partIndex",p.kind,p.text,p.attachment_id AS "attachmentId",
      p.filename,p.state,s.delivery->'target' AS target FROM agent_schedule_forward_work w
      JOIN agent_schedules s USING(schedule_id) JOIN agent_schedule_forward_parts p USING(work_id)
      WHERE p.state IN ('pending','waiting') AND (p.kind='text' OR NOT EXISTS(SELECT 1 FROM attachments a WHERE a.attachment_id=p.attachment_id AND a.status NOT IN ('ready','failed','expired','unavailable'))) AND NOT EXISTS(SELECT 1 FROM agent_schedule_forward_parts prior
        WHERE prior.work_id=p.work_id AND prior.part_index<p.part_index AND prior.state<>'sent')
      ORDER BY w.created_at,p.part_index LIMIT 32`);
    return result.rows as ForwardPart[];
  }
  async valid(part:ForwardPart):Promise<boolean> { return this.workValid(part.workId,part.accountId); }
  /** True when the rule, the source message and the account authority of one work row are still the captured ones. */
  private async workValid(workId:string,accountId:string):Promise<boolean> {
    const current=await authority(this.pool,accountId);
    if(!current) return false;
    if(!await this.scheduleReferencesLive(workId)) return false;
    return (await this.pool.query(`SELECT 1 FROM agent_schedule_forward_work w JOIN agent_schedules s USING(schedule_id)
      JOIN messages m ON m.account_id=w.account_id AND m.chat_type=w.chat_type AND m.chat_id=w.chat_id AND m.message_id=w.message_id
      WHERE w.work_id=$1 AND s.enabled AND s.rule_revision=w.revision AND w.authority=$2::jsonb
        AND EXISTS(SELECT 1 FROM line_accounts selected WHERE selected.account_id=w.selected_source->>'accountId'
          AND selected.mode<>'PAUSED' AND selected.product_role IN ('AGENT','PRIMARY_ADMIN') AND selected.own_mid=w.selected_source->>'ownMid'
          AND (selected.account_id=w.account_id OR (selected.product_role='AGENT' AND (
            (w.chat_type='direct' AND w.chat_id=selected.own_mid AND w.selected_source->>'chatId'=w.authority->>'ownMid')
            OR (w.chat_type IN ('group','room') AND EXISTS(SELECT 1 FROM conversation_members cm WHERE cm.account_id=selected.account_id
              AND cm.chat_type=w.chat_type AND cm.chat_id=w.chat_id AND cm.member_id=selected.own_mid))))))
        AND s.task->>'type'='message_forward' AND NOT(m.raw ? 'sourceDeleted') AND COALESCE(m.content->>'type','')<>'unsent'
`,
    [workId,JSON.stringify(current)])).rowCount===1;
  }
  /**
   * True when every account reference in the targets and in the external account scope of the schedule of a work row resolves to a
   * live account that is not paused and holds the AGENT or PRIMARY_ADMIN role now. A former Agent account never resolves.
   */
  private async scheduleReferencesLive(workId:string):Promise<boolean> {
    const row=(await this.pool.query<{targets:Array<{accountId?:unknown}>;scope:string[]|null}>(`SELECT s.targets,s.external_account_scope AS scope
      FROM agent_schedule_forward_work w JOIN agent_schedules s USING(schedule_id) WHERE w.work_id=$1`,[workId])).rows[0];
    if(!row) return false;
    const refs=[...row.targets.map((target)=>target.accountId),...(row.scope??[])];
    if(refs.some((ref)=>typeof ref!=='string')) return false;
    const resolved=await resolveAccountRefs(this.pool,refs as string[]);
    const ids=[...new Set(resolved.values())];
    if(ids.some((id)=>id===null)) return false;
    if(ids.length===0) return true;
    const live=await this.pool.query(`SELECT 1 FROM line_accounts WHERE account_id=ANY($1::text[]) AND mode<>'PAUSED' AND product_role IN ('AGENT','PRIMARY_ADMIN')`,[ids]);
    return live.rowCount===ids.length;
  }
  /** Rows of a pending query that are still valid. An invalid row is closed at once, so it cannot fill the LIMIT window for ever. */
  private async keepValid<T extends {workId:string;accountId:string}>(rows:T[],closeInvalid:(workId:string)=>Promise<unknown>):Promise<T[]> {
    const kept:T[]=[];
    for(const row of rows) {
      if(await this.workValid(row.workId,row.accountId)) kept.push(row);
      else await closeInvalid(row.workId);
    }
    return kept;
  }
  async mark(part:ForwardPart,state:string,errorCode:string|null=null,completingSend=false):Promise<boolean> {
    return (await this.pool.query(`UPDATE agent_schedule_forward_parts SET state=$3,error_code=$4 WHERE work_id=$1 AND part_index=$2
      AND (($5 AND state='sending') OR (NOT $5 AND state IN ('pending','waiting')))`,[part.workId,part.partIndex,state,errorCode,completingSend])).rowCount===1;
  }
  async settle():Promise<void> {
    // A waiting part of an EXTERNAL_MONITOR attachment waits for the download bridge. When the attachment is still not ready after the
    // wait limit (counted from the work row), the part fails. A terminal attachment status is handled by the drain step.
    await this.pool.query(`UPDATE agent_schedule_forward_parts p SET state='failed',error_code='${EXTERNAL_UNAVAILABLE}'
      FROM attachments a,agent_schedule_forward_work w WHERE w.work_id=p.work_id AND p.state='waiting' AND p.kind<>'text' AND a.attachment_id=p.attachment_id
      AND a.status NOT IN ('ready','failed','expired','unavailable') AND w.created_at<clock_timestamp()-interval '${EXTERNAL_WAIT_MINUTES} minutes'
      AND EXISTS(SELECT 1 FROM message_source_provenance pr WHERE pr.account_id=a.account_id AND pr.message_id=a.message_id AND pr.origin='EXTERNAL_MONITOR')`);
    await this.pool.query(`UPDATE agent_schedule_forward_parts p SET state='cancelled',error_code='forwarding_cancelled'
      FROM agent_schedule_forward_work w JOIN agent_schedules s USING(schedule_id) WHERE p.work_id=w.work_id
      AND p.state IN ('pending','waiting') AND (NOT s.enabled OR s.rule_revision<>w.revision OR EXISTS(
        SELECT 1 FROM agent_schedule_forward_parts x WHERE x.work_id=w.work_id AND (x.state IN ('failed','unknown','cancelled'))))`);
    // A disabled or changed rule closes its pending notice and Agent copy, like it cancels its parts. A deleted rule removes the rows.
    await this.pool.query(`UPDATE agent_schedule_forward_work w SET notify_state=CASE WHEN w.notify_state='pending' THEN 'failed' ELSE w.notify_state END,
      agent_state=CASE WHEN w.agent_state='pending' THEN 'skipped' ELSE w.agent_state END,
      agent_error=CASE WHEN w.agent_state='pending' THEN 'forwarding_cancelled' ELSE w.agent_error END
      FROM agent_schedules s WHERE s.schedule_id=w.schedule_id AND (w.notify_state='pending' OR w.agent_state='pending')
      AND (NOT s.enabled OR s.rule_revision<>w.revision)`);
    // A disabled or changed rule closes a work row that still waits for OCR.
    await this.pool.query(`UPDATE agent_schedule_forward_work w SET ocr_state='unavailable',ocr_detail='forwarding_cancelled'
      FROM agent_schedules s WHERE s.schedule_id=w.schedule_id AND w.ocr_state='pending' AND (NOT s.enabled OR s.rule_revision<>w.revision)`);
    // A work row with parts forwards, and its run waits for the parts only. A work row without parts waits for its OCR, notice and Agent copy.
    await this.pool.query(`UPDATE agent_schedule_runs r SET outcome=CASE
      WHEN EXISTS(SELECT 1 FROM agent_schedule_forward_parts p WHERE p.work_id=w.work_id) THEN CASE
        WHEN EXISTS(SELECT 1 FROM agent_schedule_forward_parts p WHERE p.work_id=w.work_id AND p.state='unknown') THEN 'send_unknown'
        WHEN EXISTS(SELECT 1 FROM agent_schedule_forward_parts p WHERE p.work_id=w.work_id AND p.state IN ('failed','cancelled')) THEN 'send_failed'
        ELSE 'sent' END
      WHEN w.agent_state='submitted' THEN 'submitted'
      WHEN w.agent_state IN ('failed','skipped') THEN 'failed'
      WHEN w.notify_state='shown' THEN 'notified'
      WHEN w.ocr_state IN ('miss','unclear') AND w.agent_state IS NULL AND w.notify_state IS NULL THEN 'no_messages'
      WHEN w.ocr_state='unavailable' THEN 'failed'
      ELSE 'send_failed' END FROM agent_schedule_forward_work w WHERE r.run_id=w.run_id AND r.outcome='submitting'
      AND w.ocr_state IS DISTINCT FROM 'pending'
      AND NOT EXISTS(SELECT 1 FROM agent_schedule_forward_parts p WHERE p.work_id=w.work_id AND p.state IN ('pending','waiting','sending'))
      AND (EXISTS(SELECT 1 FROM agent_schedule_forward_parts p WHERE p.work_id=w.work_id)
        OR (w.agent_state IS DISTINCT FROM 'pending' AND w.notify_state IS DISTINCT FROM 'pending'))`);
    await this.pool.query(`UPDATE agent_schedules s SET last_outcome=r.outcome FROM agent_schedule_runs r
      WHERE r.schedule_id=s.schedule_id AND r.scheduled_for=s.last_fire_at AND s.task->>'type'='message_forward'`);
  }
  /** Notices that wait to be shown. A row whose rule, message or authority changed is closed as failed. */
  async pendingNotifications(limit=20):Promise<ForwardNotification[]> {
    const rows=(await this.pool.query<ForwardNotification>(`SELECT w.work_id AS "workId",w.run_id AS "runId",w.schedule_id AS "scheduleId",s.title,
      w.account_id AS "accountId",w.chat_type AS "chatType",w.chat_id AS "chatId",w.message_id AS "messageId",w.source_title AS "sourceTitle",
      w.sender_name AS "senderName",left(COALESCE(m.text_content,''),200) AS text,
      COALESCE((SELECT array_agg(a.kind ORDER BY a.created_at,a.attachment_id) FROM attachments a WHERE a.account_id=w.account_id
        AND a.chat_type=w.chat_type AND a.chat_id=w.chat_id AND a.message_id=w.message_id),'{}') AS "attachmentKinds",m.occurred_at AS "occurredAt"
      FROM agent_schedule_forward_work w JOIN agent_schedules s USING(schedule_id)
      JOIN messages m ON m.account_id=w.account_id AND m.chat_type=w.chat_type AND m.chat_id=w.chat_id AND m.message_id=w.message_id
      WHERE w.notify_state='pending' AND s.enabled AND s.rule_revision=w.revision ORDER BY w.created_at,w.work_id LIMIT $1`,[limit])).rows;
    return this.keepValid(rows,(workId)=>this.markNotification(workId,'failed'));
  }
  async markNotification(workId:string,state:'shown'|'failed'):Promise<boolean> {
    const done=(await this.pool.query("UPDATE agent_schedule_forward_work SET notify_state=$2 WHERE work_id=$1 AND notify_state='pending'",[workId,state])).rowCount===1;
    if(done) await this.settle();
    return done;
  }
  /** Agent copies that wait to be submitted. A row whose rule, message or authority changed is closed as skipped. */
  async pendingAgentDispatches(limit=10):Promise<ForwardAgentDispatch[]> {
    const rows=(await this.pool.query<ForwardAgentDispatch>(`SELECT w.work_id AS "workId",w.run_id AS "runId",w.schedule_id AS "scheduleId",s.title,s.task->'match'->>'mode' AS "matchMode",
      r.scheduled_for AS "scheduledFor",s.provider,s.task->'actions'->'agent' AS agent,w.account_id AS "accountId",w.chat_type AS "chatType",
      w.chat_id AS "chatId",w.message_id AS "messageId",w.sender_id AS "senderId",w.sender_name AS "senderName",w.source_title AS "sourceTitle",s.external_account_scope AS "externalAccountScope"
      FROM agent_schedule_forward_work w JOIN agent_schedules s USING(schedule_id) JOIN agent_schedule_runs r ON r.run_id=w.run_id
      JOIN messages m ON m.account_id=w.account_id AND m.chat_type=w.chat_type AND m.chat_id=w.chat_id AND m.message_id=w.message_id
      WHERE w.agent_state='pending' AND s.enabled AND s.rule_revision=w.revision AND jsonb_typeof(s.task->'actions'->'agent')='object'
      ORDER BY w.created_at,w.work_id LIMIT $1`,[limit])).rows;
    return this.keepValid(rows,(workId)=>this.markAgentDispatch(workId,'skipped',null,'authority_changed'));
  }
  async markAgentDispatch(workId:string,state:'submitted'|'failed'|'skipped',jobId:string|null,error:string|null):Promise<boolean> {
    const done=(await this.pool.query("UPDATE agent_schedule_forward_work SET agent_state=$2,agent_job_id=$3,agent_error=$4 WHERE work_id=$1 AND agent_state='pending'",
      [workId,state,jobId,error])).rowCount===1;
    if(done) await this.settle();
    return done;
  }
  /**
   * Photo text work rows that wait for OCR, oldest first. A row whose rule, message or authority changed is closed as unavailable,
   * so it cannot fill the LIMIT window for ever. A row whose photos still download (and is younger than 15 minutes) is not returned.
   */
  async pendingOcrWork(limit=5):Promise<ForwardOcrWork[]> {
    const rows=(await this.pool.query<ForwardOcrWork>(`SELECT w.work_id AS "workId",w.run_id AS "runId",w.schedule_id AS "scheduleId",
      w.account_id AS "accountId",w.chat_type AS "chatType",w.chat_id AS "chatId",w.message_id AS "messageId",w.sender_name AS "senderName",
      w.source_title AS "sourceTitle",w.created_at AS "createdAt",m.occurred_at AS "occurredAt",
      ARRAY(SELECT jsonb_array_elements_text(s.task->'match'->'keywords')) AS keywords,
      COALESCE((s.task->'match'->>'verifyUnclear')::boolean,true) AS "verifyUnclear"
      FROM agent_schedule_forward_work w JOIN agent_schedules s USING(schedule_id)
      JOIN messages m ON m.account_id=w.account_id AND m.chat_type=w.chat_type AND m.chat_id=w.chat_id AND m.message_id=w.message_id
      WHERE w.ocr_state='pending' AND s.enabled AND s.rule_revision=w.revision AND s.task->'match'->>'mode'='image_text'
        AND (w.created_at<clock_timestamp()-interval '15 minutes' OR NOT EXISTS(SELECT 1 FROM attachments a WHERE a.account_id=w.account_id
          AND a.chat_type=w.chat_type AND a.chat_id=w.chat_id AND a.message_id=w.message_id AND a.kind='image'
          AND a.status NOT IN ('ready','failed','expired','unavailable')))
      ORDER BY w.created_at,w.work_id LIMIT $1`,[limit])).rows;
    return this.keepValid(rows,async (workId)=>{
      await this.pool.query(`UPDATE agent_schedule_forward_work SET ocr_state='unavailable',ocr_detail='authority_changed' WHERE work_id=$1 AND ocr_state='pending'`,[workId]);
      await this.settle();
    });
  }
  /** The image attachments of the message of a work row, in message order. */
  async ocrImages(work:Pick<ForwardOcrWork,'accountId'|'chatType'|'chatId'|'messageId'>):Promise<ForwardOcrImage[]> {
    return (await this.pool.query<ForwardOcrImage>(`SELECT attachment_id AS "attachmentId",name,status,relative_path AS "relativePath" FROM attachments
      WHERE account_id=$1 AND chat_type=$2 AND chat_id=$3 AND message_id=$4 AND kind='image' ORDER BY created_at,attachment_id LIMIT 20`,
      [work.accountId,work.chatType,work.chatId,work.messageId])).rows;
  }
  /**
   * Writes the OCR result of one work row in one transaction. Returns false when the row is no longer pending OCR or its rule changed
   * (then settle closes it). hit: text part + one image part per photo (+ notice); unclear: Agent copy; unavailable: one text part.
   */
  async finishOcr(workId:string,outcome:ForwardOcrOutcome):Promise<boolean> {
    const client=await this.pool.connect();
    let done=false;
    try {
      await client.query('BEGIN');
      const row=(await client.query<{task:AgentScheduleForwardTask}>(`SELECT s.task FROM agent_schedule_forward_work w JOIN agent_schedules s USING(schedule_id)
        WHERE w.work_id=$1 AND w.ocr_state='pending' AND s.enabled AND s.rule_revision=w.revision FOR UPDATE OF w`,[workId])).rows[0];
      if(row) {
        const actions=scheduleForwardActions(row.task);
        const detail=outcome.state==='miss' ? null : (outcome.state==='unavailable' ? outcome.detail : outcome.keywords.join(',')).slice(0,200);
        const verify=outcome.state==='unclear' && actions.agent!==null && row.task.match.mode==='image_text' && row.task.match.verifyUnclear;
        const notify=outcome.state==='hit' && actions.notify;
        await client.query(`UPDATE agent_schedule_forward_work SET ocr_state=$2,ocr_detail=$3,notify_state=$4,agent_state=$5 WHERE work_id=$1`,
          [workId,outcome.state,detail,notify?'pending':null,verify?'pending':null]);
        if(outcome.state==='hit' || outcome.state==='unavailable') {
          let index=0;
          await client.query(`INSERT INTO agent_schedule_forward_parts(work_id,part_index,kind,text,state) VALUES($1,$2,'text',$3,'pending')`,[workId,index++,outcome.text]);
          if(outcome.state==='hit') for(const image of outcome.images.slice(0,20)) await client.query(`INSERT INTO agent_schedule_forward_parts(work_id,part_index,kind,attachment_id,filename,state)
            VALUES($1,$2,'image',$3,$4,'pending')`,[workId,index++,image.attachmentId,image.name]);
        }
        done=true;
      }
      await client.query('COMMIT');
    } catch(error) {
      await client.query('ROLLBACK').catch(()=>undefined);
      throw error;
    } finally { client.release(); }
    if(done) await this.settle();
    return done;
  }
  /** The captured source of one work row of this schedule (the Agent run context); null when there is none. */
  async forwardWorkById(scheduleId:string,workId:string):Promise<ForwardRunWork|null> {
    return (await this.pool.query<ForwardRunWork>(`SELECT w.work_id AS "workId",w.run_id AS "runId",w.account_id AS "accountId",w.chat_type AS "chatType",
      w.chat_id AS "chatId",w.message_id AS "messageId",w.sender_id AS "senderId",w.sender_name AS "senderName",w.source_title AS "sourceTitle",
      w.ocr_detail AS "ocrDetail" FROM agent_schedule_forward_work w WHERE w.schedule_id=$1 AND w.work_id=$2`,[scheduleId,workId])).rows[0] ?? null;
  }
  /** The stored message of a work row, in the same account and chat, with its attachment kinds, names and states. Null when it is gone. */
  async forwardMessage(work:Pick<ForwardRunWork,'accountId'|'chatType'|'chatId'|'messageId'>):Promise<ForwardRunMessage|null> {
    const message=(await this.pool.query<{text:string;kind:string;occurred_at:Date}>(`SELECT COALESCE(text_content,'') AS text,kind,occurred_at FROM messages
      WHERE account_id=$1 AND chat_type=$2 AND chat_id=$3 AND message_id=$4`,[work.accountId,work.chatType,work.chatId,work.messageId])).rows[0];
    if(!message) return null;
    const attachments=(await this.pool.query<{kind:string;name:string|null;status:string}>(`SELECT kind,name,status FROM attachments
      WHERE account_id=$1 AND chat_type=$2 AND chat_id=$3 AND message_id=$4 ORDER BY created_at,attachment_id LIMIT 20`,
      [work.accountId,work.chatType,work.chatId,work.messageId])).rows;
    return {text:message.text,kind:message.kind,occurredAt:message.occurred_at,attachments};
  }
  /** How many Agent jobs of this rule's mention runs wait in the queue. */
  async queuedAgentJobs(scheduleId:string):Promise<number> {
    return Number((await this.pool.query<{count:string}>(`SELECT count(*) AS count FROM agent_jobs WHERE source_type='schedule' AND status='queued'
      AND starts_with(source_request_id,$1)`,[`schedule:${scheduleId}:forward:`])).rows[0]?.count ?? 0);
  }
  /** After a restart an old notice is not shown and an old Agent copy is not submitted. */
  async expireStale(maxAgeMs=10*60_000):Promise<void> {
    await this.pool.query(`UPDATE agent_schedule_forward_work SET notify_state='failed'
      WHERE notify_state='pending' AND created_at<clock_timestamp()-make_interval(secs=>$1::double precision/1000)`,[maxAgeMs]);
    await this.pool.query(`UPDATE agent_schedule_forward_work SET agent_state='skipped',agent_error='stale_after_restart'
      WHERE agent_state='pending' AND created_at<clock_timestamp()-make_interval(secs=>$1::double precision/1000)`,[maxAgeMs]);
  }
}
