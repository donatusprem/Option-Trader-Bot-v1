import { execSync } from 'child_process';
import { existsSync } from 'fs';
import path from 'path';

const logDir = path.resolve('logs');
const date = new Date().toISOString().replace(/T/, ' ').replace(/\..+/, '');

function run(cmd) {
    try {
        console.log(`> ${cmd}`);
        return execSync(cmd, { stdio: 'inherit' });
    } catch (e) {
        console.error(`Command failed: ${cmd}`);
        // Don't exit here, some commands like stash pop might "fail" if nothing to pop
    }
}

async function archive() {
    console.log('📦 Starting Telemetry Archival...');

    if (!existsSync(logDir)) {
        console.error('❌ No logs/ directory found.');
        return;
    }

    // 1. Save current branch name
    const currentBranch = execSync('git rev-parse --abbrev-ref HEAD').toString().trim();
    
    // 2. Stash any uncommitted code changes
    run('git stash');

    try {
        // 3. Switch to telemetry branch (create if doesn't exist)
        run('git checkout telemetry || git checkout -b telemetry');

        // 4. Create a custom .gitignore for this branch that ALLOWS logs
        run('echo "node_modules/\n.env\n.DS_Store" > .gitignore');

        // 5. Add and commit logs
        run('git add logs/*.log .gitignore');
        run(`git commit -m "📊 Archive: ${date}"`);

        // 6. Push to remote
        run('git push origin telemetry');

        console.log('✅ Telemetry successfully archived to branch: telemetry');
    } finally {
        // 7. Always go back to where we started
        run(`git checkout ${currentBranch}`);
        run('git stash pop');
    }
}

archive();
