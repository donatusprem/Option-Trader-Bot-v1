import puppeteer from 'puppeteer';
import 'dotenv/config';
import fs from 'fs';

(async () => {
    const browser = await puppeteer.launch({headless: 'new'});
    const page = await browser.newPage();
    const loginUrl = `https://kite.trade/connect/login?v=3&api_key=${process.env.KITE_API_KEY}`;
    await page.goto(loginUrl, { waitUntil: 'networkidle2' });
    
    await page.waitForSelector('input[id="userid"]', { timeout: 10000 });
    await page.type('input[id="userid"]', process.env.KITE_USER_ID);
    await page.type('input[id="password"]', process.env.KITE_PASSWORD);
    await page.click('button[type="submit"]');
    
    // Wait for the next screen
    await new Promise(r => setTimeout(r, 5000));
    
    const html = await page.content();
    fs.writeFileSync('totp_page.html', html);
    
    // Get exact input types available on the TOTP page
    const inputs = await page.evaluate(() => Array.from(document.querySelectorAll('input')).map(i => i.outerHTML));
    console.log('Inputs found:', inputs);
    
    await browser.close();
})();
