import { runCheckCycle } from '../api/check-vox.js';

async function main(): Promise<void> {
  const result = await runCheckCycle();
  console.log(JSON.stringify(result, null, 2));

  if (result.cinemasChecked === 0 && result.failedCinemas.length > 0) {
    process.exitCode = 1;
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
