const path = require('path');
const { organizeMedia } = require('./organize');

const resourcesDir = path.join(__dirname, '..', 'resources');
const { moved, skipped } = organizeMedia(resourcesDir);

for (const item of moved) {
  const subNote = item.subtitles.length ? ` (+ ${item.subtitles.join(', ')})` : '';
  console.log(`Organized (${item.type}): ${item.from} → ${item.to}${subNote}`);
}
for (const item of skipped) {
  console.log(`Skipped: ${item.file} (${item.reason})`);
}
console.log(`Done. Moved ${moved.length}, skipped ${skipped.length}.`);
