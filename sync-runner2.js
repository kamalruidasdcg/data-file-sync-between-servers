const { NodeSSH } = require("node-ssh");
const fs = require("fs");
const path = require("path");
const axios = require("axios");

const ssh = new NodeSSH();

// ==========================================
// 1. COMMAND LINE ARGUMENT PARSING
// ==========================================
const getArg = (name) => {
    const arg = process.argv.find((a) => a.startsWith(`--${name}=`));
    return arg ? arg.split("=")[1] : null;
};

const action = getArg("action");
const serverName = getArg("server");
const targetDate = getArg("date");
const sourceFolder = getArg("source");

if (!action || !["download", "upload"].includes(action.toLowerCase())) {
    console.error("❌ Error: --action must be 'download' or 'upload'");
    console.log("FOR UPLOAD: node sync-runner.js --action=upload --source=LAN --server=LAN --date=20260312");
    console.log("FOR DOWNLOAD: node sync-runner.js --action=download --server=NIC --date=20260312");
    process.exit(1);
}
if (!serverName || !["NIC", "LAN"].includes(serverName.toUpperCase())) {
    console.error("❌ Error: --server must be 'NIC' or 'LAN'");
    console.log("FOR UPLOAD: node sync-runner.js --action=upload --source=LAN --server=NIC --date=20260312");
    console.log("FOR DOWNLOAD: node sync-runner.js --action=download --server=NIC --date=20260312");
    process.exit(1);
}
if (!targetDate || targetDate.length !== 8) {
    console.error("❌ Error: --date must be YYYYMMDD format. (e.g., 20260311)");
    process.exit(1);
}

// ==========================================
// 2. DATE FORMATTERS
// ==========================================
const yyyy = targetDate.substring(0, 4);
const mm = targetDate.substring(4, 6);
const dd = targetDate.substring(6, 8);

const FORMAT_DD_MM_YYYY = `${dd}-${mm}-${yyyy}`;
const FORMAT_YYYY_MM_DD = `${yyyy}-${mm}-${dd}`;
const FORMAT_YYYYMMDD = targetDate;
const FORMAT_YYYYMM = `${yyyy}${mm}`;

const PARENT_PATH = "/var/www/html/obps/backend_obps";

// ==========================================
// 3. SERVER CONFIGURATIONS
// ==========================================
const SERVERS = {
    NIC: {
        name: "NIC",
        host: "10.212.122.153",
        port: 22,
        username: "grse",
        password: "NGCcloud@2025", // <-- Make sure to put your password here for sudo -S to work
        apiUrl: "https://obps.grse.in/api/v1/sync/sync_unzip",
    },
    LAN: {
        name: "LAN",
        host: "10.18.1.242",
        port: 22,
        username: "root",
        password: "Root#2024",
        apiUrl: "http://10.18.1.242:4001/api/v1/sync/sync_unzip",
    },
};

const activeConfig = SERVERS[serverName.toUpperCase()];

const ensureLocalDir = (dirPath) => {
    if (!fs.existsSync(dirPath)) fs.mkdirSync(dirPath, { recursive: true });
};

// ==========================================
// AUTO-PERMISSION FIXER (NIC SERVER)
// ==========================================
const fixNicPermissions = async (config) => {
    console.log("\n-> Elevating permissions (chmod 777) on NIC folders...");
    const sudoPrefix = config.password ? `echo ${config.password} | sudo -S ` : `sudo `;

    const dirsToFix = [
        `${PARENT_PATH}/sync`,
        `${PARENT_PATH}/uploads/compliances`,
        `${PARENT_PATH}/uploads/po`,
        `${PARENT_PATH}/uploads/paymentadvice`,
        `${PARENT_PATH}/uploads/icgrnremarks`,
        `${PARENT_PATH}/uploads/${FORMAT_YYYYMMDD}`
    ];

    for (const dir of dirsToFix) {
        await ssh.execCommand(`${sudoPrefix} mkdir -p ${dir}`);
        await ssh.execCommand(`${sudoPrefix} chmod 777 -R ${dir}`);
    }
    console.log("   ✅ Permissions successfully updated.");
};

// ==========================================
// GENERIC DOWNLOAD LOGIC
// ==========================================
const performDownload = async (config) => {
    const isLAN = config.name === "LAN";
    const isNIC = config.name === "NIC";

    console.log("DOWNLOAD START TIME", config.name, new Date());

    const localWorkspace = path.join(__dirname, "SYNC_WORKSPACE", `DOWNLOADED_FROM_${config.name}_${FORMAT_YYYYMMDD}`);
    console.log(`\n🚀 [DOWNLOAD MODE] Pulling data from ${config.name} for ${FORMAT_YYYYMMDD}...`);
    ensureLocalDir(localWorkspace);

    await ssh.connect(config);
    console.log(`✅ Connected to ${config.name} Server.`);

    try {
        if (isNIC) await fixNicPermissions(config);

        // 1. Sync Zip (BOTH)
        console.log("\n-> Downloading Database Sync Zip...");
        try {
            const zipFileName = `${FORMAT_YYYYMMDD}-${serverName}-sync_data.zip`;
            await ssh.getFile(path.join(localWorkspace, zipFileName), `${PARENT_PATH}/sync/zipData/${FORMAT_YYYYMMDD}/${zipFileName}`);
            console.log("   ✅ Success");
        } catch (e) {
            console.log("   ⚠️ Not found on server. Skipping...");
        }

        // 2. PO Tar (LAN ONLY)
        if (isLAN) {
            console.log("\n-> Taring and Downloading POs...");
            const tarName = `${FORMAT_YYYYMMDD}po.tar`;
            try {
                const checkPoRes = await ssh.execCommand(`ls *_${FORMAT_YYYYMMDD}_*`, { cwd: `${PARENT_PATH}/uploads/po` });
                if (checkPoRes.stdout) {
                    await ssh.execCommand(`tar -cf ${tarName} *_${FORMAT_YYYYMMDD}_*`, { cwd: `${PARENT_PATH}/uploads/po` });
                    await ssh.getFile(path.join(localWorkspace, tarName), `${PARENT_PATH}/uploads/po/${tarName}`);
                    await ssh.execCommand(`rm ${tarName}`, { cwd: `${PARENT_PATH}/uploads/po` });
                    console.log("   ✅ Success");
                } else {
                    console.log("   ⚠️ No PO files found for this date. Skipping...");
                }
            } catch (e) {
                console.log("   ⚠️ Error processing POs. Skipping...");
            }
        }

        // 3. General Uploads Tar (BOTH)
        console.log("\n-> Taring and Downloading General Uploads...");
        const genTarName = `${FORMAT_YYYYMMDD}_uploads.tar`;
        const genRemoteDir = `${PARENT_PATH}/uploads`;
        try {
            const checkRes = await ssh.execCommand(`ls -d ${FORMAT_YYYYMMDD}`, { cwd: genRemoteDir });
            if (checkRes.stdout) {
                await ssh.execCommand(`tar -cf ${genTarName} ${FORMAT_YYYYMMDD}`, { cwd: genRemoteDir });
                await ssh.getFile(path.join(localWorkspace, genTarName), `${genRemoteDir}/${genTarName}`);
                await ssh.execCommand(`rm ${genTarName}`, { cwd: genRemoteDir });
                console.log("   ✅ Success");
            } else {
                console.log("   ⚠️ Folder not found. Skipping...");
            }
        } catch (e) {
            console.log("   ⚠️ Error processing General Uploads.");
        }

        // 4. Compliances Tar (NIC ONLY)
        if (isNIC) {
            console.log("\n-> Taring and Downloading Compliances...");
            const compTarName = `${FORMAT_YYYYMMDD}_compliances.tar`;
            const compRemoteDir = `${PARENT_PATH}/uploads/compliances/${FORMAT_YYYYMM}`;
            try {
                const checkRes = await ssh.execCommand(`ls -d ${dd}`, { cwd: compRemoteDir });
                if (checkRes.stdout) {
                    await ssh.execCommand(`tar -cf ${compTarName} ${dd}`, { cwd: compRemoteDir });
                    await ssh.getFile(path.join(localWorkspace, compTarName), `${compRemoteDir}/${compTarName}`);
                    await ssh.execCommand(`rm ${compTarName}`, { cwd: compRemoteDir });
                    console.log("   ✅ Success");
                } else {
                    console.log("   ⚠️ Folder not found on server. Skipping...");
                }
            } catch (e) {
                console.log("   ⚠️ Error processing Compliances.");
            }
        }

        // 5. Payment Advice (LAN ONLY - Only Changed Files via find & tar)
        if (isLAN) {
            console.log(`\n-> Scanning & Taring Payment Advice files modified on ${FORMAT_YYYY_MM_DD}...`);
            const payTarName = `${FORMAT_YYYYMMDD}_paymentadvice.tar`;
            const payRemoteDir = `${PARENT_PATH}/uploads/paymentadvice`;

            try {
                // Find files modified on the specific date and export to a text file list
                const findCmd = `find . -type f -newermt "${FORMAT_YYYY_MM_DD} 00:00:00" ! -newermt "${FORMAT_YYYY_MM_DD} 23:59:59" > file_list.txt`;
                await ssh.execCommand(findCmd, { cwd: payRemoteDir });

                // Check if the list contains files
                const checkEmpty = await ssh.execCommand(`cat file_list.txt | wc -l`, { cwd: payRemoteDir });
                if (parseInt(checkEmpty.stdout) > 0) {
                    await ssh.execCommand(`tar -cf ${payTarName} -T file_list.txt`, { cwd: payRemoteDir });
                    await ssh.getFile(path.join(localWorkspace, payTarName), `${payRemoteDir}/${payTarName}`);
                    await ssh.execCommand(`rm ${payTarName} file_list.txt`, { cwd: payRemoteDir });
                    console.log("   ✅ Success");
                } else {
                    await ssh.execCommand(`rm file_list.txt`, { cwd: payRemoteDir });
                    console.log("   ⚠️ No modified files found. Skipping...");
                }
            } catch (e) {
                console.log(`   ⚠️ Error processing Payment Advice: ${e.message}`);
            }
        }

        // 6. ICGRN remarks Tar (LAN ONLY)
        if (isLAN) {
            console.log("\n-> Taring and Downloading ICGRN remarks...");
            const icgrnTarName = `${FORMAT_YYYYMMDD}_icgrnremarks.tar`;
            const icgrnRemoteDir = `${PARENT_PATH}/uploads/icgrnremarks`;

            try {
                const checkRes = await ssh.execCommand(`ls -d ${FORMAT_YYYYMMDD}`, { cwd: icgrnRemoteDir });
                if (checkRes.stdout) {
                    await ssh.execCommand(`tar -cf ${icgrnTarName} ${FORMAT_YYYYMMDD}`, { cwd: icgrnRemoteDir });
                    await ssh.getFile(path.join(localWorkspace, icgrnTarName), `${icgrnRemoteDir}/${icgrnTarName}`);
                    await ssh.execCommand(`rm ${icgrnTarName}`, { cwd: icgrnRemoteDir });
                    console.log("   ✅ Success");
                } else {
                    console.log("   ⚠️ icgrnremarks folder not found. Skipping...");
                }
            } catch (e) {
                console.log("   ⚠️ Error processing ICGRN remarks.");
            }
        }
        console.log("DOWNLOAD END TIME", config.name, new Date());
        console.log(`\n🎉 ${config.name} DOWNLOADS COMPLETE! Data saved to: SYNC_WORKSPACE/DOWNLOADED_FROM_${config.name}_${FORMAT_YYYYMMDD}`);
    } finally {
        ssh.dispose();
    }
};

// ==========================================
// GENERIC UPLOAD LOGIC
// ==========================================
const performUpload = async (config, sourceName) => {
    if (!sourceName || !["NIC", "LAN"].includes(sourceName.toUpperCase())) {
        console.error("❌ Error: When uploading, you must specify --source=NIC or --source=LAN");
        process.exit(1);
    }

    const isLAN = config.name === "LAN";
    const isNIC = config.name === "NIC";

    console.log("\n UPLOAD START TIME", config.name, new Date());

    const localWorkspace = path.join(__dirname, "SYNC_WORKSPACE", `DOWNLOADED_FROM_${sourceName.toUpperCase()}_${FORMAT_YYYYMMDD}`);

    console.log(`\n🚀 [UPLOAD MODE] Pushing data from ${sourceName} to ${config.name} for ${FORMAT_YYYYMMDD}...`);

    if (!fs.existsSync(localWorkspace)) {
        console.error(`❌ Error: Local folder ${localWorkspace} does not exist. Run the download step first!`);
        process.exit(1);
    }

    await ssh.connect(config);
    console.log(`✅ Connected to ${config.name} Server.`);

    try {
        if (isNIC) await fixNicPermissions(config);

        // 1. Database Sync Zip (BOTH)
        const zipFileName = `${FORMAT_YYYYMMDD}-${sourceName}-sync_data.zip`;
        const localSyncZip = path.join(localWorkspace, zipFileName);
        if (fs.existsSync(localSyncZip)) {
            console.log("\n-> Uploading Database Sync Zip...");
            const remoteZipDir = `${PARENT_PATH}/sync/otherServerData/Data/${FORMAT_YYYYMMDD}`;
            await ssh.execCommand(`mkdir -p ${remoteZipDir}`);
            await ssh.putFile(localSyncZip, `${remoteZipDir}/${zipFileName}`);
            console.log("   ✅ Success");

            console.log(`-> Triggering ${config.name} Database Ingestion API...`);
            try {
                const response = await axios.post(config.apiUrl, { from_date: FORMAT_YYYY_MM_DD });
                console.log(`   ✅ API Success: `, response.data);
            } catch (apiErr) {
                console.error(`   ⚠️ API Error: ${apiErr.message}`);
            }
        } else {
            console.log("\n⚠️ sync_data.zip not found locally. Skipping...");
        }

        // 2. Upload and Untar POs (NIC ONLY)
        if (isNIC) {
            const localTarPath = path.join(localWorkspace, `${FORMAT_YYYYMMDD}po.tar`);
            if (fs.existsSync(localTarPath)) {
                console.log("\n-> Uploading and Extracting POs...");
                const remotePoDir = `${PARENT_PATH}/uploads/po`;
                const tarName = `${FORMAT_YYYYMMDD}po.tar`;

                await ssh.putFile(localTarPath, `${remotePoDir}/${tarName}`);
                await ssh.execCommand(`tar -xf ${tarName}`, { cwd: remotePoDir });
                await ssh.execCommand(`rm ${tarName}`, { cwd: remotePoDir });
                console.log("   ✅ Success");
            }
        }

        // 3. General Uploads (BOTH)
        const localGenTarPath = path.join(localWorkspace, `${FORMAT_YYYYMMDD}_uploads.tar`);
        if (fs.existsSync(localGenTarPath)) {
            console.log("\n-> Uploading and Extracting General Uploads...");
            const remoteUploadsDir = `${PARENT_PATH}/uploads`;
            const tarName = `${FORMAT_YYYYMMDD}_uploads.tar`;

            await ssh.execCommand(`mkdir -p ${remoteUploadsDir}`);
            await ssh.putFile(localGenTarPath, `${remoteUploadsDir}/${tarName}`);
            await ssh.execCommand(`tar -xf ${tarName}`, { cwd: remoteUploadsDir });
            await ssh.execCommand(`rm ${tarName}`, { cwd: remoteUploadsDir });
            console.log("   ✅ Success");
        }

        // 4. Compliances (LAN ONLY)
        if (isLAN) {
            const localCompTarPath = path.join(localWorkspace, `${FORMAT_YYYYMMDD}_compliances.tar`);
            if (fs.existsSync(localCompTarPath)) {
                console.log("\n-> Uploading and Extracting Compliances...");
                const compRemoteDir = `${PARENT_PATH}/uploads/compliances/${FORMAT_YYYYMM}`;
                const tarName = `${FORMAT_YYYYMMDD}_compliances.tar`;

                await ssh.execCommand(`mkdir -p ${compRemoteDir}`);
                await ssh.putFile(localCompTarPath, `${compRemoteDir}/${tarName}`);
                await ssh.execCommand(`tar -xf ${tarName}`, { cwd: compRemoteDir });
                await ssh.execCommand(`rm ${tarName}`, { cwd: compRemoteDir });
                console.log("   ✅ Success");
            }
        }

        // 5. Payment Advice (NIC ONLY)
        if (isNIC) {
            const localPayTarPath = path.join(localWorkspace, `${FORMAT_YYYYMMDD}_paymentadvice.tar`);
            if (fs.existsSync(localPayTarPath)) {
                console.log("\n-> Uploading and Extracting Payment Advice...");
                const payRemoteDir = `${PARENT_PATH}/uploads/paymentadvice`;
                const tarName = `${FORMAT_YYYYMMDD}_paymentadvice.tar`;

                await ssh.execCommand(`mkdir -p ${payRemoteDir}`);
                await ssh.putFile(localPayTarPath, `${payRemoteDir}/${tarName}`);
                await ssh.execCommand(`tar -xf ${tarName}`, { cwd: payRemoteDir });
                await ssh.execCommand(`rm ${tarName}`, { cwd: payRemoteDir });
                console.log("   ✅ Success");
            }
        }

        // 6. ICGRN remarks (NIC ONLY)
        if (isNIC) {
            const localIcgrnTarPath = path.join(localWorkspace, `${FORMAT_YYYYMMDD}_icgrnremarks.tar`);
            if (fs.existsSync(localIcgrnTarPath)) {
                console.log("\n-> Uploading and Extracting ICGRN Remarks...");
                const remoteIcgrnDir = `${PARENT_PATH}/uploads/icgrnremarks`;
                const tarName = `${FORMAT_YYYYMMDD}_icgrnremarks.tar`;

                await ssh.execCommand(`mkdir -p ${remoteIcgrnDir}`);
                await ssh.putFile(localIcgrnTarPath, `${remoteIcgrnDir}/${tarName}`);
                await ssh.execCommand(`tar -xf ${tarName}`, { cwd: remoteIcgrnDir });
                await ssh.execCommand(`rm ${tarName}`, { cwd: remoteIcgrnDir });
                console.log("   ✅ Success");
            }
        }
        console.log("\n UPLOAD END TIME", config.name, new Date());

        console.log(`\n🎉 UPLOADS TO ${config.name} COMPLETE!`);
    } finally {
        ssh.dispose();
    }
};

// ==========================================
// EXECUTION ROUTER
// ==========================================
if (action.toLowerCase() === "download") {
    performDownload(activeConfig).catch((err) => console.error(`❌ Download Failed:`, err.message));
} else if (action.toLowerCase() === "upload") {
    performUpload(activeConfig, sourceFolder).catch((err) => console.error(`❌ Upload Failed:`, err.message));
}