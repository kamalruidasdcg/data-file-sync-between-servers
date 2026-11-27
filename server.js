const express = require("express");
const { NodeSSH } = require("node-ssh");
const fs = require("fs");
const path = require("path");
const axios = require("axios");

const app = express();
app.use(express.json());
app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));

const PARENT_PATH = "/var/www/html/obps/backend_obps";

const SERVER_DEFAULTS = {
    NIC: {
        name: "NIC",
        host: "10.212.122.153",
        port: 22,
        apiUrl: "https://obps.grse.in/api/v1/sync/sync_unzip",
    },
    LAN: {
        name: "LAN",
        host: "10.18.1.242",
        port: 22,
        apiUrl: "http://10.18.1.242:4001/api/v1/sync/sync_unzip",
    },
};

const ensureLocalDir = (dirPath) => {
    if (!fs.existsSync(dirPath)) fs.mkdirSync(dirPath, { recursive: true });
};

const parseDateFormats = (dateStr) => {
    const [yyyy, mm, dd] = dateStr.split("-");
    return {
        yyyy,
        mm,
        dd,
        FORMAT_DD_MM_YYYY: `${dd}-${mm}-${yyyy}`,
        FORMAT_YYYY_MM_DD: `${yyyy}-${mm}-${dd}`,
        FORMAT_YYYYMMDD: `${yyyy}${mm}${dd}`,
        FORMAT_YYYYMM: `${yyyy}${mm}`,
    };
};

// Throttled transfer options for node-ssh getFile / putFile


const formatEta = (seconds) => {
    if (!Number.isFinite(seconds) || seconds <= 0) return "0s";
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return mins > 0 ? `${mins}m ${String(secs).padStart(2, "0")}s` : `${secs}s`;
};

// Throttled transfer options for node-ssh getFile / putFile
const createProgressOptions = (label, sendProgress) => {
    const startTime = Date.now();
    let lastEmit = 0;

    return {
        step: (transferred, _chunk, total) => {
            const now = Date.now();
            const percent = total > 0 ? Math.min(100, Math.round((transferred / total) * 100)) : 0;

            if (now - lastEmit >= 200 || transferred >= total) {
                lastEmit = now;
                const elapsedSec = (now - startTime) / 1000;
                const bytesPerSec = elapsedSec > 0 ? transferred / elapsedSec : 0;
                const remainingBytes = Math.max(0, total - transferred);
                const etaSec = bytesPerSec > 0 ? remainingBytes / bytesPerSec : 0;

                sendProgress({
                    label,
                    transferredMB: (transferred / (1024 * 1024)).toFixed(2),
                    totalMB: (total / (1024 * 1024)).toFixed(2),
                    percent,
                    speedMBps: (bytesPerSec / (1024 * 1024)).toFixed(2),
                    eta: transferred >= total ? "Done" : formatEta(etaSec),
                });
            }
        },
    };
};

const fixNicPermissions = async (ssh, FORMAT_YYYYMMDD, log) => {
    log("-> Elevating permissions (sudo chmod 777) on NIC folders...");
    const dirsToFix = [
        `${PARENT_PATH}/sync`,
        `${PARENT_PATH}/uploads/compliances`,
        `${PARENT_PATH}/uploads/po`,
        `${PARENT_PATH}/uploads/paymentadvice`,
        `${PARENT_PATH}/uploads/icgrnremarks/${FORMAT_YYYYMMDD}`,
        `${PARENT_PATH}/uploads/${FORMAT_YYYYMMDD}`,
    ];

    for (const dir of dirsToFix) {
        await ssh.execCommand(`sudo mkdir -p ${dir}`);
        await ssh.execCommand(`sudo chmod 777 -R ${dir}`);
    }
    log("   ✅ Permissions updated.");
};

const runDownload = async ({ config, dates, modules, log, sendProgress }) => {
    const ssh = new NodeSSH();
    const { dd, FORMAT_YYYY_MM_DD, FORMAT_YYYYMMDD, FORMAT_YYYYMM } = dates;
    const isNIC = config.name === "NIC";

    const localWorkspace = path.join(
        __dirname,
        "SYNC_WORKSPACE",
        `DOWNLOADED_FROM_${config.name}_${FORMAT_YYYYMMDD}`
    );
    ensureLocalDir(localWorkspace);

    log(`🚀 [DOWNLOAD] Pulling from ${config.name} (${config.host}) for ${FORMAT_YYYYMMDD}...`);
    await ssh.connect({
        ...config,
        keepaliveInterval: 10000,
        keepaliveCountMax: 10,
        readyTimeout: 60000,
    });
    log(`✅ Connected to ${config.name}.`);

    try {
        if (isNIC) await fixNicPermissions(ssh, FORMAT_YYYYMMDD, log);

        // 1. Sync Zip
        if (modules.zipdata) {
            log("\n-> Downloading Database Sync Zip...");
            try {
                const zipFileName = `${FORMAT_YYYYMMDD}-${config.name}-sync_data.zip`;
                await ssh.getFile(
                    path.join(localWorkspace, zipFileName),
                    `${PARENT_PATH}/sync/zipData/${FORMAT_YYYYMMDD}/${zipFileName}`,
                    null,
                    createProgressOptions(`Downloading ${zipFileName}`, sendProgress)
                );
                log("   ✅ Sync Zip downloaded.");
            } catch {
                log("   ⚠️ Sync Zip not found on server. Skipping...");
            }
        }

        // 2. PO Archive
        if (modules.po) {
            log("\n-> Compressing & Downloading POs...");
            const tarName = `${FORMAT_YYYYMMDD}po.tar.gz`;
            const poDir = `${PARENT_PATH}/uploads/po`;
            try {
                const checkPo = await ssh.execCommand(`ls *_${FORMAT_YYYYMMDD}_*`, { cwd: poDir });
                if (checkPo.stdout) {
                    await ssh.execCommand(`tar -I 'gzip -1' -cf ${tarName} *_${FORMAT_YYYYMMDD}_*`, { cwd: poDir });
                    await ssh.getFile(
                        path.join(localWorkspace, tarName),
                        `${poDir}/${tarName}`,
                        null,
                        createProgressOptions(`Downloading ${tarName}`, sendProgress)
                    );
                    await ssh.execCommand(`rm ${tarName}`, { cwd: poDir });
                    log("   ✅ POs downloaded.");
                } else {
                    log("   ⚠️ No PO files found for this date.");
                }
            } catch (e) {
                log(`   ⚠️ Error processing POs: ${e.message}`);
            }
        }

        // 3. General Uploads
        if (modules.general) {
            log("\n-> Compressing & Downloading General Uploads...");
            const tarName = `${FORMAT_YYYYMMDD}_uploads.tar.gz`;
            const remoteDir = `${PARENT_PATH}/uploads`;
            try {
                const check = await ssh.execCommand(`ls -d ${FORMAT_YYYYMMDD}`, { cwd: remoteDir });
                if (check.stdout) {
                    await ssh.execCommand(`tar -I 'gzip -1' -cf ${tarName} ${FORMAT_YYYYMMDD}`, { cwd: remoteDir });
                    await ssh.getFile(
                        path.join(localWorkspace, tarName),
                        `${remoteDir}/${tarName}`,
                        null,
                        createProgressOptions(`Downloading ${tarName}`, sendProgress)
                    );
                    await ssh.execCommand(`rm ${tarName}`, { cwd: remoteDir });
                    log("   ✅ General Uploads downloaded.");
                } else {
                    log("   ⚠️ General Uploads folder not found.");
                }
            } catch (e) {
                log(`   ⚠️ Error processing General Uploads: ${e.message}`);
            }
        }

        // 4. Compliances
        if (modules.compliance) {
            log("\n-> Compressing & Downloading Compliances...");
            const tarName = `${FORMAT_YYYYMMDD}_compliances.tar.gz`;
            const remoteDir = `${PARENT_PATH}/uploads/compliances/${FORMAT_YYYYMM}`;
            try {
                const check = await ssh.execCommand(`ls -d ${dd}`, { cwd: remoteDir });
                if (check.stdout) {
                    await ssh.execCommand(`tar -I 'gzip -1' -cf ${tarName} ${dd}`, { cwd: remoteDir });
                    await ssh.getFile(
                        path.join(localWorkspace, tarName),
                        `${remoteDir}/${tarName}`,
                        null,
                        createProgressOptions(`Downloading ${tarName}`, sendProgress)
                    );
                    await ssh.execCommand(`rm ${tarName}`, { cwd: remoteDir });
                    log("   ✅ Compliances downloaded.");
                } else {
                    log("   ⚠️ Compliances folder not found.");
                }
            } catch (e) {
                log(`   ⚠️ Error processing Compliances: ${e.message}`);
            }
        }

        // 5. Payment Advice
        if (modules.paymentadvice) {
            log(`\n-> Scanning & Compressing Payment Advice modified on ${FORMAT_YYYY_MM_DD}...`);
            const tarName = `${FORMAT_YYYYMMDD}_paymentadvice.tar.gz`;
            const remoteDir = `${PARENT_PATH}/uploads/paymentadvice`;
            try {
                const findCmd = `find . -type f -newermt "${FORMAT_YYYY_MM_DD} 00:00:00" ! -newermt "${FORMAT_YYYY_MM_DD} 23:59:59" > file_list.txt`;
                await ssh.execCommand(findCmd, { cwd: remoteDir });
                const countRes = await ssh.execCommand(`cat file_list.txt | wc -l`, { cwd: remoteDir });

                if (parseInt(countRes.stdout, 10) > 0) {
                    await ssh.execCommand(`tar -I 'gzip -1' -cf ${tarName} -T file_list.txt`, { cwd: remoteDir });
                    await ssh.getFile(
                        path.join(localWorkspace, tarName),
                        `${remoteDir}/${tarName}`,
                        null,
                        createProgressOptions(`Downloading ${tarName}`, sendProgress)
                    );
                    await ssh.execCommand(`rm ${tarName} file_list.txt`, { cwd: remoteDir });
                    log(`   ✅ Payment Advice downloaded (${countRes.stdout.trim()} files).`);
                } else {
                    await ssh.execCommand(`rm file_list.txt`, { cwd: remoteDir });
                    log("   ⚠️ No modified Payment Advice files found.");
                }
            } catch (e) {
                log(`   ⚠️ Error processing Payment Advice: ${e.message}`);
            }
        }

        // 6. ICGRN Remarks
        if (modules.icgrn) {
            log("\n-> Compressing & Downloading ICGRN Remarks...");
            const tarName = `${FORMAT_YYYYMMDD}_icgrnremarks.tar.gz`;
            const remoteDir = `${PARENT_PATH}/uploads/icgrnremarks`;
            try {
                const check = await ssh.execCommand(`ls -d ${FORMAT_YYYYMMDD}`, { cwd: remoteDir });
                if (check.stdout) {
                    await ssh.execCommand(`tar -I 'gzip -1' -cf ${tarName} ${FORMAT_YYYYMMDD}`, { cwd: remoteDir });
                    await ssh.getFile(
                        path.join(localWorkspace, tarName),
                        `${remoteDir}/${tarName}`,
                        null,
                        createProgressOptions(`Downloading ${tarName}`, sendProgress)
                    );
                    await ssh.execCommand(`rm ${tarName}`, { cwd: remoteDir });
                    log("   ✅ ICGRN Remarks downloaded.");
                } else {
                    log("   ⚠️ ICGRN Remarks folder not found.");
                }
            } catch (e) {
                log(`   ⚠️ Error processing ICGRN Remarks: ${e.message}`);
            }
        }

        log(`\n🎉 ${config.name} DOWNLOAD COMPLETE!`);
        log(`📁 Saved to: ${localWorkspace}`);
    } finally {
        ssh.dispose();
    }
};

const runUpload = async ({ config, sourceName, dates, modules, log, sendProgress }) => {
    const ssh = new NodeSSH();
    const { FORMAT_YYYY_MM_DD, FORMAT_YYYYMMDD, FORMAT_YYYYMM } = dates;
    const isNIC = config.name === "NIC";

    const localWorkspace = path.join(
        __dirname,
        "SYNC_WORKSPACE",
        `DOWNLOADED_FROM_${sourceName}_${FORMAT_YYYYMMDD}`
    );

    if (!fs.existsSync(localWorkspace)) {
        throw new Error(`Local folder not found: ${localWorkspace}. Run Download from ${sourceName} first.`);
    }

    log(`🚀 [UPLOAD] Pushing ${sourceName} data to ${config.name} (${config.host}) for ${FORMAT_YYYYMMDD}...`);
    await ssh.connect({
        ...config,
        keepaliveInterval: 10000,
        keepaliveCountMax: 10,
        readyTimeout: 60000,
    });
    log(`✅ Connected to ${config.name}.`);

    try {
        if (isNIC) await fixNicPermissions(ssh, FORMAT_YYYYMMDD, log);

        // 1. Sync Zip
        if (modules.zipdata) {
            const zipFileName = `${FORMAT_YYYYMMDD}-${sourceName}-sync_data.zip`;
            const localZip = path.join(localWorkspace, zipFileName);
            if (fs.existsSync(localZip)) {
                log("\n-> Uploading Database Sync Zip...");
                const remoteZipDir = `${PARENT_PATH}/sync/otherServerData/Data/${FORMAT_YYYYMMDD}`;
                await ssh.execCommand(`mkdir -p ${remoteZipDir}`);
                await ssh.putFile(
                    localZip,
                    `${remoteZipDir}/${zipFileName}`,
                    null,
                    createProgressOptions(`Uploading ${zipFileName}`, sendProgress)
                );
                log("   ✅ Sync Zip uploaded.");

                log(`-> Triggering ${config.name} Ingestion API...`);
                try {
                    const response = await axios.post(
                        config.apiUrl,
                        { from_date: FORMAT_YYYY_MM_DD },
                        { timeout: 10 * 60 * 1000 }
                    );
                    log(`   ✅ API Response: ${JSON.stringify(response.data)}`);
                } catch (apiErr) {
                    log(`   ⚠️ API Error: ${apiErr.message}`);
                }
            } else {
                log("\n⚠️ Sync Zip not found locally. Skipping...");
            }
        }

        const uploadAndExtract = async (label, tarName, remoteDir) => {
            const localTar = path.join(localWorkspace, tarName);
            if (!fs.existsSync(localTar)) {
                log(`\n⚠️ ${label} archive (${tarName}) not found locally. Skipping...`);
                return;
            }
            log(`\n-> Uploading & Extracting ${label}...`);
            await ssh.execCommand(`mkdir -p ${remoteDir}`);
            await ssh.putFile(
                localTar,
                `${remoteDir}/${tarName}`,
                null,
                createProgressOptions(`Uploading ${tarName}`, sendProgress)
            );
            await ssh.execCommand(`tar -xzf ${tarName} --no-same-owner`, { cwd: remoteDir });
            await ssh.execCommand(`rm ${tarName}`, { cwd: remoteDir });
            log(`   ✅ ${label} uploaded & extracted.`);
        };

        if (modules.po) {
            await uploadAndExtract("POs", `${FORMAT_YYYYMMDD}po.tar.gz`, `${PARENT_PATH}/uploads/po`);
        }
        if (modules.general) {
            await uploadAndExtract("General Uploads", `${FORMAT_YYYYMMDD}_uploads.tar.gz`, `${PARENT_PATH}/uploads`);
        }
        if (modules.compliance) {
            await uploadAndExtract("Compliances", `${FORMAT_YYYYMMDD}_compliances.tar.gz`, `${PARENT_PATH}/uploads/compliances/${FORMAT_YYYYMM}`);
        }
        if (modules.paymentadvice) {
            await uploadAndExtract("Payment Advice", `${FORMAT_YYYYMMDD}_paymentadvice.tar.gz`, `${PARENT_PATH}/uploads/paymentadvice`);
        }
        if (modules.icgrn) {
            await uploadAndExtract("ICGRN Remarks", `${FORMAT_YYYYMMDD}_icgrnremarks.tar.gz`, `${PARENT_PATH}/uploads/icgrnremarks`);
        }

        log(`\n🎉 UPLOADS TO ${config.name} COMPLETE!`);
    } finally {
        ssh.dispose();
    }
};

// Render EJS frontend
app.get("/", (req, res) => {
    res.render("index", {
        today: new Date().toISOString().split("T")[0],
    });
});

// Streaming NDJSON endpoint
app.post("/api/run-sync", async (req, res) => {
    const { action, server, source, date, username, password, modules } = req.body;

    res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
    res.setHeader("Transfer-Encoding", "chunked");
    res.setHeader("Cache-Control", "no-cache");

    const log = (message) => res.write(JSON.stringify({ type: "log", message }) + "\n");
    const sendProgress = (data) => res.write(JSON.stringify({ type: "progress", ...data }) + "\n");

    try {
        if (!date || !username || !password) {
            log("❌ Error: Date, Username, and Password are required.");
            return res.end();
        }

        const baseConfig = SERVER_DEFAULTS[server];
        if (!baseConfig) {
            log("❌ Error: Invalid server selected.");
            return res.end();
        }

        const config = { ...baseConfig, username, password };
        const dates = parseDateFormats(date);

        if (action === "download") {
            await runDownload({ config, dates, modules, log, sendProgress });
        } else if (action === "upload") {
            await runUpload({ config, sourceName: source, dates, modules, log, sendProgress });
        } else {
            log("❌ Error: Invalid action.");
        }
    } catch (err) {
        log(`\n❌ FATAL ERROR: ${err.message}`);
    } finally {
        res.end();
    }
});

const PORT = 4500;
app.listen(PORT, "127.0.0.1", () => {
    console.log(`✅ Sync UI running locally at http://127.0.0.1:${PORT}`);
});