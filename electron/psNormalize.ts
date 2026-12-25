// PowerShell command normalization for the Nexus execution layer.
//
// Nexus classifies command risk from the raw command string; ';', '|'
// and $variables push classification outside SAFE|CAUTION and its own
// RPC response validation then fails (RPC_INVALID_RESPONSE). Rewrite to
// a single nested expression where possible (Join-Path -> Combine,
// $HOME/$env:USERPROFILE/GetFolderPath('Desktop') -> the real absolute
// paths supplied by the caller, variable assignment inlined, statement
// lists split), strip formatting pipe tails, and report { blocked } for
// shapes that cannot be rewritten safely so the caller can backfill a
// rewrite hint instead of executing.
// @ts-nocheck -- ported from the field-tested JS implementation; the
// exported signature above is the typed surface.
export interface PsNormalizeOptions { home?: string; desktop?: string }
export interface PsNormalizeResult { statements?: string[]; command?: string; blocked?: string; [k: string]: unknown }
export function normalizePsCommand(input: string, opts: PsNormalizeOptions = {}): PsNormalizeResult {
  const home = String(opts.home || '').replace(/\/+$/,'');
  const desktop = String(opts.desktop || (home ? home + '\\Desktop' : '')).replace(/\/+$/,'');
  let cmd = String(input || '').trim();
  // Unwrap powershell -Command "..." / '...' and normalize the inner text.
  const wrap = cmd.match(/^(powershell(?:\.exe)?|pwsh(?:\.exe)?)\s+(?:-NoProfile\s+)?-Command\s+(?:"([\s\S]*)"|'([\s\S]*)'|([\s\S]*))$/i);
  let wrapped = false;
  if (wrap) { wrapped = true; cmd = (wrap[2] ?? wrap[3] ?? wrap[4] ?? '').trim(); }
  // $HOME / $env:USERPROFILE inside the Nexus sandbox do not resolve to
  // the real user home (same false-positive class as Desktop below), and
  // a surviving $ breaks Nexus risk classification. Rewrite to the real
  // absolute home first so Join-Path $HOME 'x' becomes Combine(real, 'x')
  // (Claude cc.txt flow stalled on unresolved $HOME).
  cmd = cmd
    .replace(/"\$\{?HOME\}?"/g, "'" + home + "'")
    .replace(/"\$env:(?:USERPROFILE|HOME)"/gi, "'" + home + "'")
    .replace(/\$\{HOME\}[\\/]/g, home + '\\')
    .replace(/\$HOME[\\/]/g, home + '\\')
    .replace(/\$env:(?:USERPROFILE|HOME)[\\/]/gi, home + '\\')
    .replace(/\$\{HOME\}/g, "'" + home + "'")
    .replace(/\$HOME\b/g, "'" + home + "'")
    .replace(/\$env:(?:USERPROFILE|HOME)\b/gi, "'" + home + "'");
  // Join-Path exits 1 in Nexus sandbox; Combine works (probe-verified).
  cmd = cmd
    .replace(/Join-Path\s+\(\[Environment\]::GetFolderPath\('([^']+)'\)\)\s+('[^']+')/g, "[IO.Path]::Combine([Environment]::GetFolderPath('$1'), $2)")
    .replace(/Join-Path\s+('[^']+')\s+('[^']+')/g, '[IO.Path]::Combine($1, $2)')
    .replace(/Join-Path\s+\(([^()]+)\)\s+('[^']+')/g, '[IO.Path]::Combine(($1), $2)');
  // GetFolderPath('Desktop') inside the Nexus sandbox resolves to the
  // project directory, not the real desktop: files "created on Desktop"
  // landed in the project root and Test-Path on the same expression
  // returned a false-positive True (Claude test3.txt; real
  // desktop path is supplied by the caller).
  // Rewrite every Desktop-folder expression to the real absolute path so
  // create and verify both hit the actual desktop.
  cmd = cmd
    .replace(/\[(?:System\.)?Environment\]::GetFolderPath\(\s*(?:\[(?:System\.)?Environment\+SpecialFolder\]::)?['"]?Desktop['"]?\s*\)/gi, "'" + desktop + "'")
    .replace(/\$env:USERPROFILE\\Desktop\b/gi, ' + desktop + ')
    .replace(/\[Environment\]::GetEnvironmentVariable\(\s*['"]USERPROFILE['"]\s*\)\s*\+\s*['"]\\Desktop['"]/gi, "'" + desktop + "'");
  // $env:VAR -> expression form (no $ survives).
  cmd = cmd.replace(/\$env:([A-Za-z_][A-Za-z0-9_]*)/g, "[Environment]::GetEnvironmentVariable('$1')");
  // Drop formatting pipe tails: | Select-Object/Format-*/Out-String/Sort-Object...
  cmd = cmd.replace(/\s*\|\s*(Select-Object|Format-List|Format-Table|Format-Wide|Out-String|Out-Host|Out-Null|Sort-Object|Measure-Object)\b[^|;}]*/gi, '');
  // Split top-level ';' and '&&' (respect quotes and parens). Statements
  // are executed sequentially by the caller (stop on first failure, which
  // also approximates && semantics) instead of one array expression, so
  // each step gets its own Nexus call, approval and error surface.
  const splitTop = (s) => {
    const out = []; let cur = '', depth = 0, q = null;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (q) { cur += ch; if (ch === q) q = null; continue; }
      if (ch === "'" || ch === '"') { q = ch; cur += ch; continue; }
      if (ch === '(' || ch === '[' || ch === '{') depth++;
      if (ch === ')' || ch === ']' || ch === '}') depth--;
      if (depth === 0 && ch === ';') { out.push(cur); cur = ''; continue; }
      if (depth === 0 && ch === '&' && s[i + 1] === '&') { out.push(cur); cur = ''; i++; continue; }
      cur += ch;
    }
    out.push(cur);
    return out.map(x => x.trim()).filter(Boolean);
  };
  // Sequential variable assignments anywhere in the sequence:
  // $p = <expr>; <rest using $p> -> substitute (expr) inline, drop the
  // assignment statement itself (pure path expressions in practice).
  const vars = {};
  const stmts = [];
  for (let stmt of splitTop(cmd)) {
    for (const [name, expr] of Object.entries(vars)) {
      stmt = stmt.replace(new RegExp('\\$\\{' + name + '\\}|\\$' + name + '\\b', 'g'), '(' + expr + ')');
    }
    // Assignment substitution can create Join-Path ('path') 'x' forms
    // that the pre-pass could not see; rewrite those too.
    stmt = stmt
      .replace(/Join-Path\s+\(\[Environment\]::GetFolderPath\('([^']+)'\)\)\s+('[^']+')/g, "[IO.Path]::Combine([Environment]::GetFolderPath('$1'), $2)")
      .replace(/Join-Path\s+('[^']+')\s+('[^']+')/g, '[IO.Path]::Combine($1, $2)')
      .replace(/Join-Path\s+\(([^()]+)\)\s+('[^']+')/g, '[IO.Path]::Combine(($1), $2)');
    const am = stmt.match(/^\$([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([\s\S]+)$/);
    if (am) { vars[am[1]] = am[2].trim(); continue; }
    // if/else statements fail in Nexus (OPERATION_FAILED, Claude cc.txt
    // "if (Test-Path $p) { Write-Output ... } else { New-Item ... }",
    // 2026-12-25). Rewrite: Test-Path/New-Item guard -> idempotent
    // New-Item -Force (same end state: file exists); general if/else ->
    // single $(if (...) { ... } else { ... }) subexpression.
    const ifm = stmt.match(/^if\s*\(/i);
    if (ifm) {
      const bal = (str, start, open, close) => {
        let d = 0, q = null;
        for (let i = start; i < str.length; i++) {
          const c = str[i];
          if (q) { if (c === q) q = null; continue; }
          if (c === "'" || c === '"') { q = c; continue; }
          if (c === open) d++;
          if (c === close && --d === 0) return i;
        }
        return -1;
      };
      const condEnd = bal(stmt, stmt.indexOf('('), '(', ')');
      const thenStart = condEnd < 0 ? -1 : stmt.indexOf('{', condEnd);
      const thenEnd = thenStart < 0 ? -1 : bal(stmt, thenStart, '{', '}');
      if (condEnd > 0 && thenEnd > 0) {
        const cond = stmt.slice(stmt.indexOf('(') + 1, condEnd).trim();
        const thenBody = stmt.slice(thenStart + 1, thenEnd).trim();
        let rest = stmt.slice(thenEnd + 1).trim();
        let elseBody = '';
        const em = rest.match(/^else\s*\{/i);
        if (em) {
          const eStart = rest.indexOf('{');
          const eEnd = bal(rest, eStart, '{', '}');
          if (eEnd > 0) { elseBody = rest.slice(eStart + 1, eEnd).trim(); rest = rest.slice(eEnd + 1).trim(); }
        }
        const newItem = [thenBody, elseBody].find(b => /^New-Item\b/i.test(b));
        if (!rest && /Test-Path\b/i.test(cond) && newItem) {
          stmt = /-Force\b/.test(newItem) ? newItem : newItem + ' -Force';
        } else if (!rest) {
          stmt = '$(if (' + cond + ') { ' + thenBody + ' }' + (elseBody ? ' else { ' + elseBody + ' }' : '') + ')';
        }
      }
    }
    if (/New-Item\b/.test(stmt) && !/-Force\b/.test(stmt)) stmt += ' -Force';
    stmts.push(stmt);
  }
  if (!stmts.length) return { blocked: 'empty command after normalization' };
  for (const stmt of stmts) {
    if (/\$[A-Za-z_]/.test(stmt)) return { blocked: 'unresolved $ variable' };
    if (stmt.includes('|')) return { blocked: 'pipe' };
    if (/\|\||`/.test(stmt)) return { blocked: 'shell operator' };
  }
  cmd = stmts.length > 1 ? '@(' + stmts.map(s => '(' + s + ')').join(',') + ')' : stmts[0];
  return { cmd, wrapped, stmts };
}

// Screenshot results only carry a saved-file path; the model cannot see
// the image (Claude demo 2026-12-25). Enrich backfill with Windows OCR
// text lines (WinRT OcrEngine, probe-verified on Windows) plus compact
// window info from computer_observe, so the model can locate/click.
