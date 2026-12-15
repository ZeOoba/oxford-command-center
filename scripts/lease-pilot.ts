/**
 * Track 3 pilot CLI. Lease files are read-only inputs (Invariant 5); WAREHOUSE_DB must be a file in data/lease-pilot/.
 *
 *   npm run leases -- scan        --manifest <file>      register one reviewed lease chain
 *                                  If it stops on pages that need a person, compare each saved picture with the original. If
 *                                  nothing is missing, add "checkedPages": [1, 2] to that document and scan again
 *   npm run leases -- extract     --lease <id>           page review + both passes; needs ANTHROPIC_API_KEY
 *   npm run leases -- grade       --gold <file>          score against the hand-read gold set, BEFORE verifying
 *   npm run leases -- queue       --lease <id>           facts waiting for a human
 *   npm run leases -- verify      --fact <id> --actor <name>
 *   npm run leases -- correct     --fact <id> --actor <name> --value '<json>'
 *                                  --value null: the document ends this term, or changes it in a form that cannot be entered
 *   npm run leases -- reject      --fact <id> --actor <name>
 *   npm run leases -- add         --document <id> --field <field> --value '<json>' --page <n> --actor <name>
 *                                  --value null: as for correct
 *   npm run leases -- documents   --lease <id>           which documents are extracted and signed off
 *   npm run leases -- signoff     --lease <id> --document <id> --actor <name> [--confirm yes]
 *   npm run leases -- obligations --lease <id>           dates, once every document is signed off
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { renameSyncWithRetry } from '../server/lib/rename-retry';
import { loadEnvFile } from '../server/load-env';
import { openWarehouse } from '../server/warehouse/db';
import { addFact, correctFact, rejectFact, verifyFact } from '../server/warehouse/lease-facts-persist';
import { gradeLease } from '../server/warehouse/lease-grade';
import { UncheckedPages } from '../server/warehouse/lease-page-text';
import {
  Manifest,
  documentStates,
  extractLease,
  pictureName,
  pilotDbPath,
  scanManifest,
  signOffDocument,
  uncoveredFields,
  writeObligations,
  type DocumentReport,
} from '../server/warehouse/lease-pilot';

function need(name: string): string {
  const i = process.argv.indexOf(`--${name}`);
  const v = i >= 0 ? process.argv[i + 1] : undefined;
  if (!v) throw new Error(`missing --${name}`);
  return v;
}
const readJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));

loadEnvFile();
mkdirSync(join('data', 'lease-pilot'), { recursive: true }); // /data/ is gitignored: this holds real lease terms
const db = openWarehouse(pilotDbPath(process.env.WAREHOUSE_DB));
try {
  const command = process.argv[2];
  if (command === 'scan') {
    const manifest = Manifest.parse(readJson(need('manifest')));
    const warnings = await scanManifest(db, manifest).catch((e: unknown) => {
      if (e instanceof UncheckedPages) {
        // A new folder each time, so a picture from an earlier scan is never taken for this one's.
        const folder = join('data', 'lease-pilot', 'pages-to-check', manifest.leaseCanonicalId, new Date().toISOString().replaceAll(':', '-'));
        mkdirSync(folder, { recursive: true });
        for (const { path, page, png } of e.pages) {
          writeFileSync(join(folder, pictureName(manifest, path, page)), Buffer.from(png, 'base64'));
        }
        console.error(`Pictures of the pages to check are in ${folder}`);
      }
      throw e;
    });
    for (const w of warnings) console.warn(`CHECK  ${w}`);
    console.log(`${manifest.documents.length} document(s) registered for ${manifest.leaseCanonicalId}`);
  } else if (command === 'extract') {
    const lease = need('lease');
    const file = join('data', 'lease-pilot', `${lease}.review.json`);
    // Read first, so a damaged file stops the run before any paid call. Documents no longer registered are dropped.
    const registered = new Set(documentStates(db, lease).map((d) => d.path));
    let reports = existsSync(file) ? (readJson(file) as DocumentReport[]).filter((o) => registered.has(o.path)) : [];
    await extractLease(db, lease, {}, (r) => {
      // Keep the other documents' reports: this run may stop before it reaches them.
      reports = [...reports.filter((o) => o.path !== r.path), r];
      writeFileSync(`${file}.tmp`, JSON.stringify(reports, null, 2));
      renameSyncWithRetry(`${file}.tmp`, file);
      const marks = r.reviews.reduce((n, p) => n + p.marks.length, 0);
      console.log(r.path);
      console.log(`  signatures: ${r.signatures}  hand marks: ${marks}  needs a human: ${r.disputed.join(', ') || 'nothing'}`);
    });
  } else if (command === 'grade') {
    const gold = readJson(need('gold')) as {
      leases: Array<{ leaseCanonicalId: string; expected: Record<string, unknown> }>;
    };
    for (const lease of gold.leases) {
      const runs = Math.max(0, ...documentStates(db, lease.leaseCanonicalId).map((d) => d.runs));
      console.log(`${lease.leaseCanonicalId}${runs > 1 ? `  CHECK: graded after ${runs} extractions, not the first` : ''}`);
      for (const [field, g] of Object.entries(gradeLease(db, lease.leaseCanonicalId, lease.expected))) {
        console.log(`  ${field.padEnd(24)} ${g.verdict.padEnd(14)} ${{ true: 'flagged', false: 'NOT flagged', check: 'CHECK' }[`${g.flagged}`]}`);
        if (g.verdict === 'correct') continue;
        if (g.flagged === 'check') console.log('    another document recorded nothing here: if it sets or changes this term, count this as NOT flagged');
        console.log(`    expected ${JSON.stringify(lease.expected[field])}`);
        console.log(`    got      ${JSON.stringify(g.got)}`);
      }
    }
  } else if (command === 'queue') {
    console.table(
      db
        .prepare(
          `SELECT f.fact_id, d.document_id, f.field, f.value_json, f.page, f.quote, f.status, d.path FROM lease_facts f
             JOIN documents d ON d.document_id = f.document_id
            WHERE f.lease_canonical_id = ? AND f.status IN ('disputed','extracted') ORDER BY d.chain_seq, f.page`,
        )
        .all(need('lease')),
    );
  } else if (command === 'verify') {
    verifyFact(db, need('fact'), need('actor'));
  } else if (command === 'reject') {
    rejectFact(db, need('fact'), need('actor'));
  } else if (command === 'correct') {
    console.log(correctFact(db, need('fact'), JSON.parse(need('value')), need('actor')));
  } else if (command === 'add') {
    const page = Number(need('page'));
    const value = JSON.parse(need('value')) as unknown;
    console.log(addFact(db, { documentId: need('document'), field: need('field'), value, page, actor: need('actor') }));
  } else if (command === 'documents') {
    console.table(documentStates(db, need('lease')));
  } else if (command === 'signoff') {
    const [lease, document, actor] = [need('lease'), need('document'), need('actor')];
    console.log(`Nothing recorded from this document for: ${uncoveredFields(db, lease, document).join(', ') || 'no field'}`);
    if (process.argv.includes('--confirm') && need('confirm') === 'yes') {
      signOffDocument(db, lease, document, actor);
      console.log('signed off');
    } else {
      console.log('If the document does set or change one of these, use "add" (--value null if it ends the term or cannot be entered). If not, repeat with --confirm yes.');
    }
  } else if (command === 'obligations') {
    const { written, blocked, notRead } = writeObligations(db, need('lease'));
    console.log(`${written} obligation(s) written`);
    for (const b of blocked) console.log(`  HELD BACK  ${b}`);
    for (const d of notRead) console.log(`  NOT READ   ${d}: if it changes the lease, fix its type in the manifest`);
  } else {
    throw new Error('usage: npm run leases -- scan|extract|grade|queue|verify|correct|reject|add|documents|signoff|obligations');
  }
} finally {
  db.close();
}
