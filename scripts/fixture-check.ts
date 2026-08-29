/**
 * Audits a fixture library against what the corpus will actually ask for.
 *
 *   npx tsx scripts/fixture-check.ts --provider fixture-kenburns
 *
 * Speech is matched exactly on `contentKey` and a miss throws at generation
 * time — after the run has already planned, linted and started spending wall
 * clock. This answers the same question up front, and cheaply.
 *
 * Deliberately separate from the bake scripts: those run in Python and are
 * deleted at handoff, while the question "does this library still cover the
 * corpus?" outlives them. It is also the natural place to notice that a re-plan
 * changed the copy and orphaned half the voice fixtures.
 */
import fs from 'node:fs';
import { loadLibrary } from '../src/adapters/fixture.js';
import { describeLibrary, entriesOfKind } from '../src/schema/fixtures.js';
import { fromRoot } from '../src/util/paths.js';

interface Args {
  provider: string;
  plan: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { provider: 'fixture-kenburns', plan: fromRoot('runs', 'fixture-plan.json') };
  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case '--provider': {
        const value = argv[++i];
        if (!value) throw new Error('--provider needs a library id');
        args.provider = value;
        break;
      }
      case '--plan': {
        const value = argv[++i];
        if (!value) throw new Error('--plan needs a path');
        args.plan = value;
        break;
      }
      default:
        throw new Error(`Unknown argument "${argv[i]}"`);
    }
  }
  return args;
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));

  // Throws on a bad manifest, a providerId/directory mismatch, or a listed file
  // that is not on disk.
  const library = loadLibrary(args.provider);
  console.log(`library    ${describeLibrary(library)}`);

  const nonCommercial = library.entries.filter(e => e.nonCommercial);
  if (nonCommercial.length > 0) {
    const licences = [...new Set(nonCommercial.map(e => e.licence))].join(', ');
    console.log(`licence    ${nonCommercial.length} non-commercial entr(ies): ${licences}`);
    console.log('           Fine for testing that never ships. Not fine in a deliverable.');
  }

  if (!fs.existsSync(args.plan)) {
    console.log('');
    console.log(`no plan at ${args.plan} — coverage not checked.`);
    console.log('  npx tsx scripts/fixture-plan.ts');
    return;
  }

  const plan = JSON.parse(fs.readFileSync(args.plan, 'utf-8')) as {
    requests: { kind: string; contentKey: string; source: string; language: string | null }[];
  };

  let gaps = 0;
  for (const kind of ['avatar', 'voice'] as const) {
    const needed = plan.requests.filter(r => r.kind === kind);
    if (needed.length === 0) continue;

    const have = new Set(entriesOfKind(library, kind).map(e => e.contentKey));
    const missing = needed.filter(r => !have.has(r.contentKey));
    gaps += missing.length;

    console.log('');
    console.log(`${kind}     ${needed.length - missing.length}/${needed.length} covered`);
    for (const request of missing) {
      const text = request.source.length > 56 ? `${request.source.slice(0, 53)}…` : request.source;
      console.log(`  MISSING  ${request.contentKey.slice(0, 12)}  ${request.language ?? '  '}  "${text}"`);
    }
  }

  const footage = entriesOfKind(library, 'footage');
  console.log('');
  console.log(`footage    ${footage.length} clip(s) in the pool (picked by tag, not matched exactly)`);
  if (footage.length === 0) {
    console.log('           A run that requests footage will fail. Bake some, or use a mixed');
    console.log('           adapter set — see ADAPTER_SETS in src/adapters/registry.ts.');
  } else {
    const durations = footage.map(e => e.durationSec).sort((a, b) => a - b);
    console.log(`           durations ${durations[0]}s … ${durations[durations.length - 1]}s`);
  }

  console.log('');
  if (gaps > 0) {
    console.log(`${gaps} speech fixture(s) missing. Generation will throw on those scenes.`);
    process.exit(1);
  }
  console.log('every speech request the corpus makes has a fixture.');
}

main();
