// Playwright 의 JSON 보고서를 읽어 돌려야 할 시험을 모두 돌렸는지 본다(e2e-test.ps1 이 부른다).
//   node packaging/ci/e2e-count.mjs <results.json> [새 자료로 따로 돌리는 파일…]
// 건너뛴 시험이 있어도 Playwright 는 성공(0)으로 끝나서, 한 번도 돌지 않은 파일이 통과로 보인다. 따로 돌리는 파일의 것만
// 빼고 모두 돌렸으면 0, 하나라도 빠졌거나 돌릴 시험이 없으면 1 로 끝난다.
import fs from 'node:fs';

const [report, ...apart] = process.argv.slice(2);
const due = [];
function collect(suite) {
  for (const spec of suite.specs ?? []) {
    const file = `e2e/${spec.file}`;
    if (!apart.includes(file)) for (const t of spec.tests) due.push({ name: `${file} ${spec.title}`, ran: t.status !== 'skipped' });
  }
  (suite.suites ?? []).forEach(collect);
}
JSON.parse(fs.readFileSync(report, 'utf8')).suites.forEach(collect);

const missed = due.filter((t) => !t.ran);
console.log(`시험 ${due.length}개 가운데 ${due.length - missed.length}개를 돌림`);
for (const t of missed) console.log(`돌리지 않음: ${t.name}`);
process.exitCode = due.length === 0 || missed.length > 0 ? 1 : 0;
