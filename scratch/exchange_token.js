import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import 'dotenv/config';

async function main() {
    const apiKey = process.env.KITE_API_KEY;
    const apiSecret = process.env.KITE_API_SECRET;
    const requestToken = '8WaxBzliSI6VdcrS5vPFg18Fj6bqmEso';

    if (!apiKey || !apiSecret) {
        console.error('Missing credentials in .env');
        process.exit(1);
    }

    const hashFormat = `${apiKey}${requestToken}${apiSecret}`;
    const checksum = crypto.createHash('sha256').update(hashFormat).digest('hex');

    const formData = new URLSearchParams();
    formData.append('api_key', apiKey);
    formData.append('request_token', requestToken);
    formData.append('checksum', checksum);

    console.log('Exchanging request_token for access_token...');
    const tokenRes = await fetch('https://api.kite.trade/session/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Kite-Version': '3' },
        body: formData
    });

    const tokenData = await tokenRes.json();
    
    if (tokenData.status === 'error') {
        console.error('Token exchange failed:', tokenData.message);
        process.exit(1);
    }

    const accessToken = tokenData.data.access_token;
    console.log('✅ Access token received!');

    const tokenFile = path.resolve('data/.kite-token');
    const dir = path.dirname(tokenFile);
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }

    fs.writeFileSync(tokenFile, JSON.stringify({
        accessToken,
        date: new Date().toISOString().split('T')[0]
    }));

    console.log(`Token saved to: ${tokenFile}`);
}

main();
