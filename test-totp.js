import { TOTP } from 'totp-generator';
const result = TOTP.generate('LGGY7R4GBPSH4YANLWKH76QIUIKYTLGL');
console.log('Result type:', typeof result);
console.log('Keys:', Object.keys(result));
console.log('OTP inside result:', result.otp);
console.log('String conversion:', String(result));
