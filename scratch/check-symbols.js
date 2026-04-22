
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../.env') });

const apiKey = process.env.KITE_API_KEY;
const tokenPath = path.resolve(__dirname, '../data/.kite-token');
const { accessToken } = JSON.parse(fs.readFileSync(tokenPath, 'utf8'));

async function check() {
    try {
        const url = `https://api.kite.trade/instruments/NFO`;
        const res = await fetch(url, {
            headers: {
                'X-Kite-Version': '3',
                'Authorization': `token ${apiKey}:${accessToken}`
            }
        });
        const text = await res.text();
        const lines = text.split('\n');
        
        const header = lines[0].split(',');
        const symbolIdx = header.indexOf('tradingsymbol');
        const expiryIdx = header.indexOf('expiry');
        const nameIdx = header.indexOf('name');

        const nifty28 = lines.slice(1)
            .map(l => l.split(','))
            .filter(cols => cols[nameIdx] === '"NIFTY"' && cols[expiryIdx] === '2026-04-28');
        
        console.log('Sample NIFTY symbols for 2026-04-28:');
        nifty28.slice(0, 10).forEach(cols => console.log(cols[symbolIdx]));

    } catch (e) {
        console.error('Error:', e.message);
    }
}

check();
