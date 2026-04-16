/**
 * Automated Login / Session Generator for Zerodha Kite.
 * Bypasses manual login by spinning up a headless browser, typing credentials,
 * generating the TOTP from secret, and fetching the request_token,
 * which is then exchanged for the final access_token.
 */

import puppeteer from 'puppeteer';
import { TOTP } from 'totp-generator';
import fetch from 'node-fetch';
import { createLogger } from '../utils/logger.js';
import 'dotenv/config';

const log = createLogger('AutoLogin');

export class KiteAuthenticator {
  constructor() {
    this.apiKey = process.env.KITE_API_KEY;
    this.apiSecret = process.env.KITE_API_SECRET;
    this.userId = process.env.KITE_USER_ID;
    this.password = process.env.KITE_PASSWORD;
    this.totpSecret = process.env.KITE_TOTP_SECRET;
  }

  async generateSession() {
    if (!this.apiKey || !this.apiSecret || !this.userId || !this.password || !this.totpSecret) {
      log.error('Missing credentials in .env. Cannot auto-login.');
      throw new Error('Missing Kite credentials for Auto-Login');
    }

    log.info('Starting automated Kite login sequence...');
    let browser = null;

    try {
      browser = await puppeteer.launch({
        headless: "new",
        args: ['--no-sandbox', '--disable-setuid-sandbox']
      });
      const page = await browser.newPage();

      // Go to Kite Connect Login
      const loginUrl = `https://kite.trade/connect/login?v=3&api_key=${this.apiKey}`;
      await page.goto(loginUrl, { waitUntil: 'networkidle2' });

      // Check if we are at the login screen
      await page.waitForSelector('input[type="text"]', { timeout: 10000 });

      // Enter User ID and password
      await page.type('input[type="text"]', this.userId);
      await page.type('input[type="password"]', this.password);
      
      // Click login button
      await page.click('button[type="submit"]');

      // Wait for TOTP input field to appear (usually 6 digits)
      await page.waitForSelector('input[label="App Code"]', { timeout: 10000 }).catch(async () => {
         // sometimes the label is different, grab the only text input available that isn't userid
         await page.waitForSelector('input[type="text"]', { timeout: 10000 });
      });

      // Generate TOTP code
      const { otp } = TOTP.generate(this.totpSecret);
      log.info('Generated TOTP code successfully');

      // Find the TOTP field and type the code
      const inputElements = await page.$$('input[type="text"]');
      if(inputElements.length > 0) {
          // Assuming the last input text field is the totp
          await inputElements[inputElements.length - 1].type(otp);
      } else {
          // Fallback if structured differently
          await page.keyboard.type(otp); 
      }
      
      // Sometimes code submit is automatic upon 6 digits, if not, click submit
      // We will wait and see if redirect happens
      log.info('Waiting for redirect to grab request_token...');
      
      let requestToken = null;
      
      // Intercept request to our redirect URI or evaluate URL
      await page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 15000 }).catch((e) => log.warn('Navigation wait timed out, checking url anyway'));
      
      const currentUrl = page.url();
      if (currentUrl.includes('request_token=')) {
        const urlObj = new URL(currentUrl);
        requestToken = urlObj.searchParams.get('request_token');
      }
      
      // Secondary check just in case we hit an authorization page (Kite 3 sometimes asks to "Authorize App")
      if (!requestToken) {
         try {
           const authorizeBtn = await page.$('button.button-orange');
           if (authorizeBtn) {
             await authorizeBtn.click();
             await page.waitForNavigation({ waitUntil: 'networkidle2' });
             const newUrl = page.url();
             if (newUrl.includes('request_token=')) {
               requestToken = new URL(newUrl).searchParams.get('request_token');
             }
           }
         } catch(e) {}
      }

      if (!requestToken) {
        throw new Error('Failed to extract request_token from URL path: ' + currentUrl);
      }

      log.info('Retrieved request token. Exchanging for access_token...');
      await browser.close();

      // Exchange request token for access token via Kite API directly
      // Required signature generation: sha256 of api_key + request_token + api_secret
      const crypto = await import('crypto');
      const hashFormat = `${this.apiKey}${requestToken}${this.apiSecret}`;
      const checksum = crypto.createHash('sha256').update(hashFormat).digest('hex');

      const formData = new URLSearchParams();
      formData.append('api_key', this.apiKey);
      formData.append('request_token', requestToken);
      formData.append('checksum', checksum);

      const tokenRes = await fetch('https://api.kite.trade/session/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Kite-Version': '3' },
        body: formData
      });

      const tokenData = await tokenRes.json();
      
      if (tokenData.status === 'error') {
        throw new Error(`Token exchange failed: ${tokenData.message}`);
      }

      const accessToken = tokenData.data.access_token;
      log.info(`✅ Auto-login complete! Access token valid for today.`);
      
      return accessToken;

    } catch (err) {
      if (browser) await browser.close();
      log.error(`Auto-login sequence failed`, { error: err.message });
      throw err;
    }
  }
}

export default KiteAuthenticator;
