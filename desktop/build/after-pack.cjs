// electron-builder afterPack hook: ad-hoc sign the macOS app before the DMG is made.
// Without a Developer ID certificate, electron-builder skips signing and leaves Electron's original
// signature broken by the edited bundle, which macOS reports as "Crew is damaged". An ad-hoc
// signature keeps the bundle valid; users then only see the usual unidentified-developer prompt.
const { execFileSync } = require('node:child_process');
const path = require('node:path');

exports.default = async function afterPack(ctx) {
  if (ctx.electronPlatformName !== 'darwin') return;
  const app = path.join(ctx.appOutDir, `${ctx.packager.appInfo.productFilename}.app`);
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
  execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
  console.log(`  • ad-hoc signed ${app}`);
};
