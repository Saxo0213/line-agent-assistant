import type { SafeDiagnostic } from '@line-agent/contracts';
import type { Locale } from '../locale.js';

const recovery: Record<Locale, Record<SafeDiagnostic['recovery'], string>> = {
  en: { retry: 'Retry this action.', reconnect: 'Reconnect the account.', relogin: 'Sign in again with LINE QR login.', check_configuration: 'Check configuration and access permissions.', reopen_app: 'Reopen the application.', wait: 'Wait for recovery.', none: 'No action is required.', inspect_outcome: 'Check the outcome before trying again.' },
  'zh-TW': { retry: '請重試這項操作。', reconnect: '請重新連線此帳號。', relogin: '請重新使用 LINE QR Code 登入。', check_configuration: '請檢查設定與存取權限。', reopen_app: '請重新開啟應用程式。', wait: '請等待恢復。', none: '不需要採取行動。', inspect_outcome: '請先確認操作結果，再決定是否重試。' },
  ja: { retry: '操作を再試行してください。', reconnect: 'アカウントを再接続してください。', relogin: 'LINE QR コードで再度ログインしてください。', check_configuration: '設定とアクセス権を確認してください。', reopen_app: 'アプリを開き直してください。', wait: '復旧をお待ちください。', none: '操作は不要です。', inspect_outcome: '再試行する前に結果を確認してください。' },
  ko: { retry: '작업을 다시 시도하세요.', reconnect: '계정을 다시 연결하세요.', relogin: 'LINE QR 코드로 다시 로그인하세요.', check_configuration: '설정과 접근 권한을 확인하세요.', reopen_app: '앱을 다시 여세요.', wait: '복구를 기다리세요.', none: '조치가 필요하지 않습니다.', inspect_outcome: '다시 시도하기 전에 결과를 확인하세요.' },
};
export const diagnosticLabels: Record<Locale, { operation: string; stage: string; reason: string; failureKind: string; upstreamStatus: string; upstreamCode: string; detail: string; recovery: string; reference: string; legacy: string }> = {
  en: { operation: 'Operation', stage: 'Stage', reason: 'Reason', failureKind: 'Native error kind', upstreamStatus: 'HTTP status', upstreamCode: 'LINE response code', detail: 'Detail', recovery: 'Recovery', reference: 'Reference', legacy: 'Diagnostic detail was not recorded.' },
  'zh-TW': { operation: '操作', stage: '階段', reason: '原因', failureKind: 'LINEJS 錯誤類型', upstreamStatus: 'HTTP 狀態碼', upstreamCode: 'LINE 回應碼', detail: '細節', recovery: '處理方式', reference: '紀錄編號', legacy: '當時未記錄詳細診斷資訊。' },
  ja: { operation: '操作', stage: '段階', reason: '理由', failureKind: 'LINEJS エラー種別', upstreamStatus: 'HTTP ステータス', upstreamCode: 'LINE 応答コード', detail: '詳細', recovery: '対処', reference: '参照番号', legacy: '詳細な診断情報は記録されていません。' },
  ko: { operation: '작업', stage: '단계', reason: '원인', failureKind: 'LINEJS 오류 종류', upstreamStatus: 'HTTP 상태', upstreamCode: 'LINE 응답 코드', detail: '세부 정보', recovery: '복구 방법', reference: '참조', legacy: '진단 세부 정보가 기록되지 않았습니다.' },
};
const databaseResourceCopy: Record<Locale, Record<string, { title: string; recovery: string }>> = {
  en: {
    'code:53200': { title: 'Database out of memory', recovery: 'The computer has no free memory left. Close unused programs, then retry this action.' },
    'code:53100': { title: 'Database disk full', recovery: 'Free up disk space, then retry this action.' },
    'code:53300': { title: 'Database connections full', recovery: 'Wait a moment, then retry this action.' },
    'code:53000': { title: 'Database resources insufficient', recovery: 'Close unused programs, then retry this action.' },
  },
  'zh-TW': {
    'code:53200': { title: '資料庫記憶體不足', recovery: '電腦的可用記憶體已用完。請關閉不用的程式，再重試這項操作。' },
    'code:53100': { title: '資料庫磁碟空間不足', recovery: '請清出磁碟空間，再重試這項操作。' },
    'code:53300': { title: '資料庫連線數已滿', recovery: '請稍候再重試這項操作。' },
    'code:53000': { title: '資料庫資源不足', recovery: '請關閉不用的程式，再重試這項操作。' },
  },
  ja: {
    'code:53200': { title: 'データベースのメモリ不足', recovery: 'コンピューターの空きメモリがありません。使っていないプログラムを閉じてから、操作を再試行してください。' },
    'code:53100': { title: 'データベースのディスク容量不足', recovery: 'ディスクの空き容量を確保してから、操作を再試行してください。' },
    'code:53300': { title: 'データベースの接続数が上限', recovery: 'しばらく待ってから、操作を再試行してください。' },
    'code:53000': { title: 'データベースのリソース不足', recovery: '使っていないプログラムを閉じてから、操作を再試行してください。' },
  },
  ko: {
    'code:53200': { title: '데이터베이스 메모리 부족', recovery: '컴퓨터의 사용 가능한 메모리가 모두 소진되었습니다. 사용하지 않는 프로그램을 닫고 작업을 다시 시도하세요.' },
    'code:53100': { title: '데이터베이스 디스크 공간 부족', recovery: '디스크 공간을 확보한 뒤 작업을 다시 시도하세요.' },
    'code:53300': { title: '데이터베이스 연결 수 초과', recovery: '잠시 기다린 뒤 작업을 다시 시도하세요.' },
    'code:53000': { title: '데이터베이스 리소스 부족', recovery: '사용하지 않는 프로그램을 닫고 작업을 다시 시도하세요.' },
  },
};
export function databaseResourceTitle(locale: Locale, diagnostic: SafeDiagnostic | undefined): string | undefined { return diagnostic?.detail ? databaseResourceCopy[locale][diagnostic.detail]?.title : undefined; }
export function diagnosticRecovery(locale: Locale, diagnostic: SafeDiagnostic): string { return (diagnostic.detail ? databaseResourceCopy[locale][diagnostic.detail]?.recovery : undefined) ?? recovery[locale][diagnostic.recovery]; }
