/**
 * Automated Login / Session Generator for Zerodha Kite.
 * Bypasses manual login by spinning up a headless browser, typing credentials,
 * generating the TOTP from secret, and fetching the request_token,
 * which is then exchanged for the final access_token.
 */

import puppeteer from 'puppeteer';
import { TOTP } from 'totp-generator';
import fs from 'fs';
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
      const launchOptions = {
        headless: "new",
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
      };
      
      const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;
      const windowsDefault = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

      if (executablePath) {
        log.info(`Using provided executable path: ${executablePath}`);
        launchOptions.executablePath = executablePath;
      } else if (fs.existsSync(windowsDefault)) {
        log.info('Using Windows default Chrome path');
        launchOptions.executablePath = windowsDefault;
      }

      browser = await puppeteer.launch(launchOptions);
      const page = await browser.newPage();

      // Go to Kite Connect Login
      const loginUrl = `https://kite.trade/connect/login?v=3&api_key=${this.apiKey}`;
      await page.goto(loginUrl, { waitUntil: 'networkidle2' });

      // Check if we are at the login screen
      const bodyText = await page.evaluate(() => document.body.innerText);
      if (bodyText.includes('error_type') || bodyText.includes('Invalid `api_key`')) {
          log.error('Kite rejected the API Key: ' + bodyText);
          throw new Error('Kite API Key rejected by connect endpoint. Ensure your API Key is valid.');
      }

      log.info('Waiting for login form to render...');
      await page.waitForSelector('input[id="userid"]', { timeout: 20000 });

      // Enter User ID and password
      await page.type('input[id="userid"]', this.userId);
      await page.type('input[id="password"]', this.password);
      
      // Click login button
      await page.click('button[type="submit"]');

      // Wait for TOTP input field to appear (usually 6 digits)
      log.info('Waiting for TOTP sequence...');
      await page.waitForSelector('input[type="number"]', { timeout: 15000 }).catch(async () => {
         await page.waitForSelector('input[label="External TOTP"]', { timeout: 15000 });
      });

      // Generate TOTP code
      const { otp } = await TOTP.generate(this.totpSecret);
      log.info('Generated TOTP code successfully: ' + otp);

      // Find the TOTP field and type the code
      const inputElements = await page.$$('input[type="number"]');
      if(inputElements.length > 0) {
          await inputElements[inputElements.length - 1].type(otp);
      } else {
          await page.keyboard.type(otp); 
      }
      
      // Sometimes code submit is automatic upon 6 digits, if not, click submit
      // We will wait and see if redirect happens
      log.info('Waiting for redirect to grab request_token...');
      
      let requestToken = null;
      // Detect redirect directly to avoid chrome-error://chromewebdata/ crash on localhost
      page.on('request', (req) => {
          const rUrl = req.url();
          if (rUrl.includes('request_token=')) {
              requestToken = new URL(rUrl).searchParams.get('request_token');
          }
      });
      
      // Intercept request to our redirect URI or evaluate URL
      await page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 10000 }).catch(() => {});
      
      const currentUrl = page.url();
      if (!requestToken && currentUrl.includes('request_token=')) {
        requestToken = new URL(currentUrl).searchParams.get('request_token');
      }
      
      // Secondary check just in case we hit an authorization page (Kite 3 sometimes asks to "Authorize App")
      if (!requestToken) {
         try {
           const authorizeBtn = await page.$('.button-orange') || await page.$('.button-blue') || await page.$('button[type="button"]');
           if (authorizeBtn) {
             log.info('Found authorization button, clicking...');
             await authorizeBtn.click();
             await page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 8000 }).catch(() => {});
             if (!requestToken && page.url().includes('request_token=')) {
               requestToken = new URL(page.url()).searchParams.get('request_token');
             }
           }
         } catch(e) {
             const htmlLog = await page.evaluate(() => document.body.innerText);
             log.error('Authorize page body: ' + htmlLog.substring(0, 500));
         }
      }

      const finalUrl = page.url();
      if (!requestToken) {
        throw new Error('Failed to extract request_token from URL path: ' + finalUrl);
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
