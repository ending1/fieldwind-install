// pocket-bridge: Which approval requests are risky (승인 전 확인).
// The app asks for the fingerprint (or the screen lock) before allowing these when its
// setting is "위험한 승인만". A reason in Korean, or null. Plain patterns, so it can miss
// things and flag harmless ones: it decides when to ask, it does not block anything.
'use strict';

const { tr } = require('./i18n');

// Temporary folders: Linux's, and Termux's own ($PREFIX/tmp, $TMPDIR) on the phone.
// And where a phone keeps what was just downloaded (shared Download, Termux's storage link).
const TMPD = '(?:/tmp|/var/tmp|/dev/shm|/data/(?:data|user/0)/com\\.termux/files/usr/tmp|\\$\\{?TMPDIR\\}?|\\$\\{?PREFIX\\}?/tmp'
  + '|(?:~|\\$\\{?HOME\\}?|/data/data/com\\.termux/files/home)/storage/(?:downloads|shared/Download)|/sdcard/Download|/storage/emulated/0/Download)';
const BASH_RULES = [
  [/\.pocket-bridge\/(token|sql\/secrets\.json)\b/, '브리지 토큰·DB 비밀번호 파일 접근'],
  [/\bgit\s+push\b[^;&|]*(\s--force\b|\s-f\b|\s--force-with-lease\b|\s\+\S)/, '강제 push (원격 기록을 덮어씀)'],
  [/\bgit\s+push\b/, 'git push (원격 저장소 변경)'],
  [/\bgit\s+(reset\s+--hard|clean\s+-\w*f|checkout\s+(--\s|\.\s*$)|restore\b|branch\s+-D|stash\s+(drop|clear)|filter-branch|rebase\b)/, '작업 내용을 버리거나 기록을 바꾸는 git 명령'],
  [/\bsvn\s+(commit|ci|import|delete|del|remove|rm|copy|cp|move|mv|mkdir|lock|unlock|propset)\b[^;&|]*\b(svn|https?):\/\//, 'SVN 서버 변경'],
  [/\bsvn\s+(commit|ci|import)\b/, 'SVN 커밋 (서버 변경)'],
  [/\bsvn\s+revert\b/, 'SVN 변경 버리기'],
  [/(^|[;&|(\s])(sudo|su|doas)\s/, '관리자 권한 실행'],
  [/\brm\s+(-\w*[rRf]\w*|--recursive|--force)\b/, '파일·폴더 삭제 (rm -r/-f)'],
  [/\b(find)\b[^;&|]*\s(-delete|-exec\s+rm)\b/, '찾은 파일 일괄 삭제'],
  [/\b(curl|wget)\b[^;&]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/, '내려받은 스크립트를 바로 실행'],
  // a program in a temporary folder is usually one just downloaded (get-pip.py and the like)
  // (the interpreter a word of its own, or a path to it: not "build.sh /tmp/out" or "--source /tmp")
  [new RegExp('(?:^|[\\s;&|(]|/)(python[\\d.]*|node|bash|sh|zsh|perl|ruby|php|source)\\s+(-\\S+\\s+)*[\'"]?' + TMPD + '/'
    + '|(^|[;&|(]\\s*)\\.\\s+[\'"]?' + TMPD + '/' // . /tmp/x
    + '|(^|[;&|(]\\s*)[\'"]?' + TMPD + '/[^\\s;&|]+' // /tmp/x run directly
    + '|\\b(cd|pushd)\\s+[\'"]?' + TMPD + '(?![\\w.-])[^;&|]*[;&|]+\\s*(python[\\d.]*|node|bash|sh|\\./)'), '임시·다운로드 폴더의 프로그램 실행 (방금 받은 파일일 수 있음)'],
  [/\b(mkfs(\.\w+)?|fdisk|parted)\b|\bdd\s+[^;&|]*\bof=/, '디스크에 직접 쓰기'],
  [/\b(chmod|chown)\s+(-\w*R\w*|--recursive)\b/, '권한·소유자 일괄 변경'],
  [/\b(kill|pkill|killall)\b/, '프로세스 종료'],
  [/\b(DROP|TRUNCATE)\s+(TABLE|DATABASE|SCHEMA|USER|INDEX|VIEW)\b|\bDELETE\s+FROM\s+(?![^;]*\bWHERE\b)|\bALTER\s+TABLE\b[^;]*\bDROP\b/i, 'DB 데이터·구조 삭제'],
  [/\b(npm|pnpm|yarn)\s+publish\b|\bmvn\b[^;&|]*\bdeploy\b|\bgh\s+(release\s+(create|delete)|repo\s+(delete|create|edit)|pr\s+merge|secret)\b|\bdocker\s+push\b/, '외부로 배포·공개'],
  [/\b(scp|sftp|rsync)\b|\bssh\s+\S/, '다른 서버에 접속·전송'],
  // bundled short options too (-sSd, -fT), --json, wget --body-data/--body-file
  [/\b(curl|wget)\b[^;&|]*(\s-[a-zA-Z]*[dFT][a-zA-Z]*\b|\s--data\S*|\s--json\b|\s--form\S*|\s--upload-file\b|\s-X\s*(POST|PUT|PATCH|DELETE)\b|\s--request[= ](POST|PUT|PATCH|DELETE)\b|\s--post-(data|file)\b|\s--body-(data|file)\b|\s--method[= ](POST|PUT|PATCH))/, '파일·데이터를 밖으로 보냄 (curl/wget 업로드)'],
  [/(^|[;&|(\s/])(nc|ncat|netcat|socat|telnet)\s/, '다른 컴퓨터와 직접 연결 (nc 등)'],
  [/\bcrontab\s+(-r|-e|\S+\.\w+)|\bcrontab\s*$/, '예약 작업 변경'],
];

// Files whose change can lock the user out, leak secrets, or change what runs later.
const SENSITIVE = /(^|[\s/'"=])(\.ssh\/|\.gnupg\/|\.subversion\/auth|\.env(\.[\w-]+)?(?=$|[\s'"])|\.netrc|\.npmrc|\.pypirc|\.gitconfig|\.git\/(config|hooks\/)|\.bashrc|\.bash_profile|\.profile|\.zshrc|\.claude\/(settings[\w.-]*\.json|CLAUDE\.md|agents\/|commands\/|hooks\/|skills\/)|CLAUDE(\.local)?\.md(?=$|[\s'"])|\.claude\.json|\.pocket-bridge\/|\.termux\/|credentials|id_(rsa|ed25519|ecdsa)|\.(pem|key|p12|pfx|jks|keystore)(?=$|[\s'"]))/;
const WRITES_IN_SHELL = /(>|\btee\b|\bsed\s+-i|\bmv\b|\bcp\b|\brm\b|\bchmod\b|\bln\b|\btruncate\b)/;

function permRisk(toolName, input) {
  const i = input && typeof input === 'object' ? input : {};
  if (toolName === 'Bash') {
    const cmd = String(i.command || '');
    for (const [re, why] of BASH_RULES) if (re.test(cmd)) return tr(why);
    if (SENSITIVE.test(cmd) && WRITES_IN_SHELL.test(cmd)) return tr('민감한 설정·키 파일 변경');
    return null;
  }
  // MCP tools that change something outside (Jira, Confluence, mail, repositories ...): by the
  // operation's name; reads (get, list, search ...) are not.
  if (/^mcp__/.test(toolName)) {
    const op = String(toolName).split('__').pop();
    const name = op === 'executeDestructive' || op === 'executeWrite' ? op + (i.name ? ':' + i.name : '') : op;
    // Reads only by a known read verb (get, list, search ...) or a read-only name (...Info,
    // ...Status); anything else may change something, so it is asked (unknown verbs included:
    // run_, start_, stop_, submit ...).
    // a whole word: checkout_branch is not "check", queryAndDelete is not "query"
    const VERB = /^(get|list|search|fetch|read|lookup|find|describe|show|view|check|count|preview|download|whoami|executeRead)(?=$|[A-Z_\-])/;
    // SQL tools: judged by the statement. Not risky only when every statement only reads:
    // SELECT / WITH / EXPLAIN / SHOW / DESC, with no INTO and no side-effect calls. A name that
    // says it changes something (queryAndDelete) is risky whatever the statement.
    if (/^(query|execute_?sql|run_?sql|sql)(?=$|[A-Z_-])/.test(op) || /^(Query|Sql)(?=$|[A-Z_-])/.test(op)) {
      if (/delete|remove|destructive|drop|truncate|update|insert|write/i.test(op)) return tr('외부 서비스 변경 (MCP: {op})', { op: name });
      const sqlText = String(i.sql || i.query || i.statement || i.statements || JSON.stringify(i));
      // quoted text first (a '--' or ';' inside quotes is not a comment or a statement end)
      // Quoting this cannot follow (MySQL backslash escapes, Postgres $$ ... $$, q'[...]'): not judged, asked.
      if (/\\|\$\$|\$\w+\$|\bq'./i.test(sqlText)) return tr('외부 서비스 변경 (MCP: {op})', { op: name });
      const stripped = sqlText.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"/g, "''");
      const stmts = stripped.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, ' ').split(';').map((x) => x.trim()).filter(Boolean);
      const reads = stmts.length && stmts.every((x) => /^(select|with|explain|show|desc|describe)\b/i.test(x) && !/\binto\b/i.test(x)
        && !/\b(dbms_\w+|pg_terminate_backend|pg_cancel_backend|lo_import|lo_export|xp_cmdshell|load_file|sleep|benchmark)\b/i.test(x)
        && !/\b(insert|update|delete|merge|drop|truncate|alter|create|grant|revoke|rename|lock|upsert|execute|exec|call|begin|declare)\b/i.test(x));
      return reads ? null : tr('외부 서비스 변경 (MCP: {op})', { op: name });
    }
    const readOnly = VERB.test(op)
      || /^[a-z]+(UserInfo|Info|Status|Details?|Context|Resources|Metadata|Usage|Profiles|Schema)$/i.test(op) || /^(db_whoami|db_usage|db_profiles)$/.test(op);
    if (readOnly && !/delete|remove|destructive/i.test(op)) return null;
    return tr('외부 서비스 변경 (MCP: {op})', { op: name });
  }
  if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(toolName)) {
    const f = String(i.file_path || i.notebook_path || '');
    if (SENSITIVE.test(f)) return tr('민감한 설정·키 파일 변경');
    return null;
  }
  return null;
}

module.exports = { permRisk };
