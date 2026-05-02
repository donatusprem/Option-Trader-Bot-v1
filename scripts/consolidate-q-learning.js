/**
 * Consolidation Script: Q-Learning knowledge merger.
 * 
 * Merges worker-specific Q-tables into the main knowledge bank.
 * Uses weighted averaging for Q-values based on visit counts (if available) 
 * or simple average.
 */

import { readFileSync, writeFileSync, existsSync, readdirSync, unlinkSync } from 'fs';
import path from 'path';

const DATA_DIR = 'data_bank';
const MAIN_FILE = path.join(DATA_DIR, 'q_table.json');

function consolidate() {
  console.log('--- Consolidating Q-Learning Knowledge ---');
  
  const files = readdirSync(DATA_DIR).filter(f => f.startsWith('q_table_worker_') && f.endsWith('.json'));
  
  if (files.length === 0) {
    console.log('No worker files found to consolidate.');
    return;
  }

  const globalQ = {};
  const counts = {}; // Keep track of how many workers have seen a state-action
  let minEps = 1.0;
  let totalKeys = 0;

  for (const file of files) {
    const filePath = path.join(DATA_DIR, file);
    try {
      const data = JSON.parse(readFileSync(filePath, 'utf8'));
      const q = data.q || {};
      const eps = data.eps || 1.0;

      if (eps < minEps) minEps = eps;

      for (const [key, val] of Object.entries(q)) {
        globalQ[key] = (globalQ[key] || 0) + val;
        counts[key] = (counts[key] || 0) + 1;
        totalKeys++;
      }
      
      console.log(`- Merged ${file} (${Object.keys(q).length} keys, eps: ${eps.toFixed(3)})`);
    } catch (err) {
      console.error(`- Failed to read ${file}: ${err.message}`);
    }
  }

  // Average the Q-values
  for (const key in globalQ) {
    globalQ[key] = globalQ[key] / counts[key];
  }

  // Save to main file
  writeFileSync(MAIN_FILE, JSON.stringify({ q: globalQ, eps: minEps }, null, 2));
  console.log(`\nDONE: Main Q-table updated with ${Object.keys(globalQ).length} unique state-actions.`);
  console.log(`Final Epsilon: ${minEps.toFixed(3)}`);

  // Cleanup
  console.log('\nCleaning up worker files...');
  for (const file of files) {
    unlinkSync(path.join(DATA_DIR, file));
  }
}

consolidate();
