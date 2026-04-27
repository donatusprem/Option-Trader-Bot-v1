/**
 * FII Historical Data Bank Builder — fetches last 90 days of participant OI from NSE
 */

import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';

const BASE_DIR = "data_bank/historical";
const OUT_FILE = path.join(BASE_DIR, "fii_historical.json");

function fetchCSV(url) {
  try {
    const cmd = `curl -s -A "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36" -H "Referer: https://www.nseindia.com/" "${url}"`;
    const result = execSync(cmd).toString();
    return result.includes('FII') ? result : null;
  } catch (e) {
    return null;
  }
}

function parseCSV(csvContent) {
  const lines = csvContent.split('\n').map(l => l.trim()).filter(Boolean);
  if (lines.length < 5) return null;
  // Headers are on the SECOND line (index 1)
  const headers = lines[1].split(',').map(h => h.trim());
  const idxLong = headers.findIndex(h => h.includes('Future Index Long'));
  const idxShort = headers.findIndex(h => h.includes('Future Index Short'));
  if (idxLong < 0 || idxShort < 0) return null;

  const getData = (name) => {
    // Data starts after the headers (index 2+)
    const row = lines.slice(2).find(l => l.toUpperCase().startsWith(name.toUpperCase()));
    if (!row) return null;
    const cols = row.split(',').map(c => parseInt(c.trim()) || 0);
    return { long: cols[idxLong], short: cols[idxShort] };
  };

  const fii = getData('FII');
  const pro = getData('PRO');
  const client = getData('CLIENT');
  if (!fii || !pro || !client) return null;

  const fiiRatio = fii.long / (fii.long + fii.short);
  const proRatio = pro.long / (pro.long + pro.short);
  const clientShort = client.short > client.long;

  let sentiment = "Neutral";
  if (fiiRatio > 0.52 && proRatio > 0.52 && clientShort) sentiment = "Strongly Bullish (Synergy)";
  else if (fiiRatio < 0.48 && proRatio < 0.48 && !clientShort) sentiment = "Strongly Bearish (Synergy)";
  else if (fiiRatio > 0.52) sentiment = "Bullish";
  else if (fiiRatio < 0.48) sentiment = "Bearish";

  return { sentiment, ratio: fiiRatio, fii, pro, client };
}

async function main() {
  console.log("🏛️  Building Institutional Data Bank (90 Days)...");
  if (!fs.existsSync(BASE_DIR)) fs.mkdirSync(BASE_DIR, { recursive: true });

  const history = {};
  const today = new Date();
  
  for (let i = 0; i < 90; i++) {
    const d = new Date();
    d.setDate(today.getDate() - i);
    
    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const yyyy = d.getFullYear();
    const dateKey = `${yyyy}-${mm}-${dd}`;
    const url = `https://nsearchives.nseindia.com/content/nsccl/fao_participant_oi_${dd}${mm}${yyyy}.csv`;

    process.stdout.write(`  - Checking ${dateKey}... `);
    const csv = fetchCSV(url);
    if (csv) {
      const data = parseCSV(csv);
      if (data) {
        history[dateKey] = data;
        console.log(`✅ [${data.sentiment}]`);
      } else {
        console.log(`❌ (Parse Failed)`);
      }
    } else {
      console.log(`⏭️ (No Archive)`);
    }
    // Respectful delay
    await new Promise(r => setTimeout(r, 200));
  }

  fs.writeFileSync(OUT_FILE, JSON.stringify(history, null, 2));
  console.log(`\n🚀 Institutional Bank Saved: ${OUT_FILE} (${Object.keys(history).length} days)`);
}

main();
