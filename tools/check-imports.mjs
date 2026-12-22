import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

function walk(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) walk(path);
    else if (entry.name.endsWith('.ts')) {
      const source = readFileSync(path, 'utf8');
      if (
        /from ['"][^'"]*(?:\/repositories\/|\/infrastructure\/)[^'"]*['"]/.test(
          source,
        )
      ) {
        throw new Error(
          `Forbidden cross-module implementation import: ${path}`,
        );
      }
    }
  }
}

if (existsSync('src/modules')) walk('src/modules');
