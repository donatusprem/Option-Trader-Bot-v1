import { TOTP } from 'totp-generator';
import 'dotenv/config';

async function main() {
    const secret = process.env.KITE_TOTP_SECRET;
    if (!secret) {
        console.error('KITE_TOTP_SECRET not found in .env');
        process.exit(1);
    }
    const { otp } = await TOTP.generate(secret);
    console.log(otp);
}

main();
