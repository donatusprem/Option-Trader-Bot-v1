// Standalone debug to check if loadRegimeConfig reads the right file
import { loadRegimeConfig } from './src/config/regimeConfig.js';
import path from 'path';
import fs from 'fs';

const cfgPath = path.resolve('config', 'regime-config.json');
console.log('Config path:', cfgPath);
console.log('File exists:', fs.existsSync(cfgPath));
const cfg = loadRegimeConfig();
console.log('Loaded config:', JSON.stringify(cfg, null, 2));