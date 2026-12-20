// Cloud backup: characters and all their chats (branches included, summaries not) go to the update service as
// pieces named by the SHA-256 of their JSON, so whatever the server already holds is skipped. The key it returns
// merges them into another device or browser within 15 days. The service is the one in `rphub-update-api`.
(function () {
    const { reactive } = Vue;
    const apiUrl = String(document.querySelector('meta[name="rphub-update-api"]')?.content || '')
        .trim()
        .replace(/\/+$/, '');
    const MB = 1024 * 1024;
    const MAX_BACKUP_BYTES = 1024 * MB;
    const SCOPED_NAMES = ['chat', 'branches'];
    const LAST_BACKUP_STORAGE_KEY = 'rp_hub_cloud_backup';
    const encoder = new TextEncoder();
    const storage = () => window.RPHubStorage;
    const formatMB = bytes => `${(bytes / MB).toFixed(1)} MB`;

    const readError = (status, text) => {
        let message = '';
        try { message = JSON.parse(text).error; } catch (_) { /* Not JSON. */ }
        return new Error(message || `云端服务出错（${status}）`);
    };
    const request = async (path, options = {}) => {
        let response;
        try {
            response = await fetch(`${apiUrl}${path}`, { cache: 'no-store', ...options });
        } catch (_) {
            throw new Error('连不上云端服务，请检查网络后重试');
        }
        if (response.ok) return response;
        throw readError(response.status, await response.text().catch(() => ''));
    };
    const postJson = (path, body) => request(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    }).then(response => response.json());
    // XHR rather than fetch, because only XHR reports how much of an upload has been sent.
    const uploadPiece = (method, hash, body, encoding, onFraction) => new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open(method, `${apiUrl}/v1/backup/blobs/${hash}`);
        xhr.setRequestHeader('Content-Type', 'application/octet-stream');
        xhr.setRequestHeader('X-Blob-Encoding', encoding);
        xhr.upload.onprogress = event => event.lengthComputable && onFraction(event.loaded / event.total);
        xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(readError(xhr.status, xhr.responseText)));
        xhr.onerror = () => reject(new Error('文件上传中断（' + method + '，' + formatMB(body.byteLength) + '），请检查网络和服务器上传限制'));
        xhr.send(body);
    });
    // The server sends pieces gzipped and the browser unpacks them, so the bytes counted here match a piece's size.
    const downloadPiece = async (key, { hash, size }, onBytes = () => {}) => {
        const reader = (await request(`/v1/backup/${key}/blobs/${hash}`)).body.getReader();
        const bytes = new Uint8Array(size);
        let received = 0;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (received + value.length > size) throw new Error('备份大小不符，请重新下载');
            bytes.set(value, received);
            received += value.length;
            onBytes(received);
        }
        if (received !== size || await sha256(bytes) !== hash) throw new Error('备份内容校验失败，请重新下载');
        return JSON.parse(new TextDecoder().decode(bytes));
    };

    const transfer = (pieces, label, onProgress, schedule, run) => {
        const total = pieces.reduce((sum, piece) => sum + piece.size, 0);
        let done = 0;
        const report = () => onProgress({ label, percent: total ? done / total * 100 : 100, detail: formatMB(done) + ' / ' + formatMB(total) });
        report();
        return schedule(pieces, async piece => {
            const planned = piece.size;
            let previous = 0;
            const advance = bytes => {
                done += bytes - previous;
                previous = bytes;
                report();
            };
            await run(piece, advance);
            if (previous !== planned) advance(planned);
        });
    };

    const uploadBatches = async (pieces, run) => {
        for (let i = 0; i < pieces.length;) {
            const start = i++;
            let size = pieces[start].size;
            while (i < pieces.length && i - start < 3 && size + pieces[i].size <= 4 * MB) size += pieces[i++].size;
            const tasks = pieces.slice(start, i).map(run);
            const failed = (await Promise.allSettled(tasks)).find(result => result.status === 'rejected');
            if (failed) throw failed.reason;
        }
    };

    // 比对和恢复共用本次下载的速度记录，跳过的本地数据不参与测速。
    const createDownloader = key => {
        let limit = 3, fast = 0;
        const read = async (piece, report) => {
            const start = performance.now();
            const value = await downloadPiece(key, piece, report);
            // 给大文件留出传输时间。连续一轮较快才加一个，遇到慢请求及时减少。
            const elapsed = performance.now() - start;
            const mb = piece.size / MB;
            fast = elapsed < 300 + mb * 500 ? fast + 1 : 0;
            if (elapsed > 900 + mb * 3000) limit = Math.max(2, limit - 1);
            else if (fast >= limit) {
                limit = Math.min(6, limit + 1);
                fast = 0;
            }
            return value;
        };
        const schedule = (pieces, run) => new Promise((resolve, reject) => {
            // 先传小文件，按解压后大小限制同时处理的数据。超过 4 MB 的单独传。
            const queue = pieces.slice().sort((a, b) => a.size - b.size);
            let next = 0, active = 0, bytes = 0, error;
            const fill = () => {
                while (!error && active < limit && next < queue.length) {
                    const piece = queue[next];
                    if (active && bytes + piece.size > 4 * MB) break;
                    next++;
                    active++;
                    bytes += piece.size;
                    run(piece).catch(e => { error ||= e; }).finally(() => {
                        active--;
                        bytes -= piece.size;
                        fill();
                    });
                }
                // 失败后等已启动的写入全部结束，再让调用方清理临时数据。
                if (!active) error ? reject(error) : resolve();
            };
            fill();
        });
        return { read, schedule };
    };

    const encode = value => encoder.encode(JSON.stringify(value ?? null));
    const sha256 = async bytes => Array.from(
        new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
        byte => byte.toString(16).padStart(2, '0')
    ).join('');
    const gzip = bytes => (typeof CompressionStream === 'function'
        ? new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer()
        : Promise.resolve(null));

    // Field order and empty fields (the page adds some to a character when it is opened) do not make cards differ.
    const isEmptyField = value => value === undefined || value === null || value === ''
        || (Array.isArray(value) ? value.length === 0 : typeof value === 'object' && Object.keys(value).length === 0);
    const canonical = (value) => {
        if (Array.isArray(value)) return value.map(canonical);
        if (!value || typeof value !== 'object') return value;
        return Object.fromEntries(Object.keys(value).sort()
            .filter(field => !isEmptyField(value[field]))
            .map(field => [field, canonical(value[field])]));
    };
    const isSameCard = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

    // Chats and branch lists of the given characters, by owner; a branch's chat is named "<uuid>__branch__<id>".
    const listScopedEntries = async (uuids) => {
        const { getLegacyDb, getMainDb, getStorageLogicalKey, initDB, readStorageKeys } = storage();
        await initDB();
        const keys = [...await readStorageKeys(getMainDb()), ...await readStorageKeys(getLegacyDb())];
        const owners = new Map(uuids.map(uuid => [uuid, []]));
        new Set(keys.map(getStorageLogicalKey)).forEach((logicalKey) => {
            const name = SCOPED_NAMES.find(item => logicalKey.startsWith(`${item}_`));
            if (!name) return;
            const id = logicalKey.slice(name.length + 1);
            owners.get(window.RPHubStoryBranches.getStoryBranchOwnerId(id))?.push({ name, id });
        });
        return owners;
    };

    // `replaces` is this device's previous key, which the server retires once the new backup exists.
    const createBackup = async (onProgress, replaces) => {
        const { getScopedStoredValue, getStoredValue } = storage();
        const characters = ((await getStoredValue('characters')) || []).filter(character => character?.uuid);
        if (!characters.length) throw new Error('还没有角色卡可以备份');
        const owners = await listScopedEntries(characters.map(character => character.uuid));
        const total = characters.reduce((count, character) => count + 1 + owners.get(character.uuid).length, 0);

        // 1. Every piece is measured and named first, so an oversized backup fails before anything is sent.
        //    `read` fetches it again for sending, so only the active batch needs to be encoded.
        const pieces = [];
        let totalBytes = 0;
        const measure = async (piece, value) => {
            const bytes = encode(value);
            totalBytes += bytes.length;
            if (totalBytes > MAX_BACKUP_BYTES) throw new Error('角色卡和聊天加起来超过 1GB，超出单次备份上限');
            Object.assign(piece, { hash: await sha256(bytes), size: bytes.length });
            pieces.push(piece);
            onProgress({ label: '正在整理数据', percent: pieces.length / total * 100, detail: `${pieces.length} / ${total} 项` });
            return piece;
        };
        const manifest = [];
        for (const character of characters) {
            const entries = [];
            for (const { name, id } of owners.get(character.uuid)) {
                const value = await getScopedStoredValue(name, id);
                if (value !== undefined) entries.push(await measure({ name, id, read: () => getScopedStoredValue(name, id) }, value));
            }
            const name = String(character.name || '').slice(0, 200);
            manifest.push(await measure({ uuid: character.uuid, name, read: () => character, entries }, character));
        }

        // 2. The server says which pieces it lacks; the rest are skipped.
        const hashes = [...new Set(pieces.map(piece => piece.hash))];
        const missing = new Set();
        let method = 'PUT';
        for (let index = 0; index < hashes.length; index += 1000) {
            const check = await postJson('/v1/backup/check', { hashes: hashes.slice(index, index + 1000) });
            if (check.uploadMethod === 'POST') method = 'POST';
            check.missing.forEach(hash => missing.add(hash));
        }
        const pending = pieces.filter(piece => missing.has(piece.hash));
        const skipped = pieces.length - pending.length;

        // 3. Recheck the hash after reading because chats can change while the backup runs.
        const sent = new Set();
        await transfer(pending, '正在上传', onProgress, uploadBatches, async (piece, report) => {
            if (sent.has(piece.hash)) return;
            const planned = piece.size;
            const bytes = encode(await piece.read());
            Object.assign(piece, { hash: await sha256(bytes), size: bytes.length });
            if (sent.has(piece.hash)) return;
            sent.add(piece.hash);
            const packed = await gzip(bytes);
            await uploadPiece(method, piece.hash, packed || bytes, packed ? 'gzip' : 'identity', fraction => report(fraction * planned));
        });
        onProgress({ label: '正在生成密钥', percent: 100, detail: '' });
        return { ...await postJson('/v1/backup', { characters: manifest, replaces }), total: pieces.length, skipped };
    };

    // Look-alike letters are read as the digits they resemble, as the server does.
    const normalizeKey = key => String(key || '').toUpperCase().replace(/[^0-9A-Z]/g, '')
        .replace(/O/g, '0').replace(/[IL]/g, '1');

    // Sorts the backup's characters against this browser: a card identical to the local one is skipped with all its
    // chats, the same character with a different card takes the backup's card and chats, the rest are added.
    const fetchBackup = async (rawKey, onProgress) => {
        const key = normalizeKey(rawKey);
        if (key.length !== 16) throw new Error('密钥应为 16 位字母和数字');
        const { characters } = await request(`/v1/backup/${key}`).then(response => response.json());
        const local = new Map(((await storage().getStoredValue('characters')) || []).map(character => [character?.uuid, character]));
        const files = createDownloader(key);
        const plan = { files, added: [], replaced: [], skipped: [] };
        const compare = [];
        for (const item of characters) (local.has(item.uuid) ? compare : plan.added).push(item);
        let done = 0;
        await files.schedule(compare, async item => {
            const card = local.get(item.uuid);
            if (await sha256(encode(card)) !== item.hash) {
                const incoming = await files.read(item);
                if (!isSameCard(card, incoming)) item.card = incoming;
            }
            (item.card ? plan.replaced : plan.skipped).push(item);
            done++;
            onProgress({ label: '正在比对本机角色卡', percent: done / compare.length * 100, detail: done + ' / ' + compare.length + ' 个' });
        });
        return plan;
    };

    const applyBackup = async ({ files, added, replaced }, onProgress) => {
        const { createRestore, getScopedStoredValue, getStoredValue } = storage();
        const items = [...added, ...replaced];
        const entries = items.flatMap(item => item.entries);
        const incoming = new Map();
        const restore = createRestore();
        try {
            await transfer([...items, ...entries], '正在下载', onProgress, files.schedule, async (piece, report) => {
                if (piece.uuid) {
                    incoming.set(piece.uuid, piece.card || await files.read(piece, report));
                    return;
                }
                const { name, id } = piece;
                const local = await getScopedStoredValue(name, id);
                if (local !== undefined && await sha256(encode(local)) === piece.hash) return;
                const value = await files.read(piece, report);
                if (name === 'chat' && !Array.isArray(value)) throw new Error('备份聊天格式错误');
                await restore.stage(name, id, value);
                if (name === 'chat') restore.remove('classic_memories', id);
            });
            // A replaced character keeps nothing the backup lacks, such as a branch made only here.
            const incomingKeys = new Set(entries.map(entry => `${entry.name}_${entry.id}`));
            const owners = await listScopedEntries(replaced.map(item => item.uuid));
            for (const list of owners.values()) {
                for (const { name, id } of list) {
                    if (incomingKeys.has(`${name}_${id}`)) continue;
                    restore.remove(name, id);
                    if (name === 'chat') restore.remove('classic_memories', id);
                }
            }
            const localCharacters = (await getStoredValue('characters')) || [];
            const merged = localCharacters.map(character => incoming.get(character?.uuid) || character);
            added.forEach(item => merged.push(incoming.get(item.uuid)));
            onProgress({ label: '正在保存到本机', percent: 100, detail: '' });
            await restore.commit(merged);
        } catch (error) {
            await restore.discard();
            throw error;
        }
    };

    const useCloudBackup = ({ saveAll, toast }) => {
        const cloudBackup = reactive({
            enabled: Boolean(apiUrl),
            mode: '', // 'upload' or 'download' while its dialog is open
            busy: false,
            progress: null, // { label, percent, detail }
            key: '',
            expiresAt: 0,
            restoreKey: ''
        });
        try {
            const last = JSON.parse(localStorage.getItem(LAST_BACKUP_STORAGE_KEY) || 'null');
            if (last?.expiresAt > Date.now()) Object.assign(cloudBackup, { key: last.key, expiresAt: last.expiresAt });
        } catch (_) { /* Storage can be blocked in local-file mode. */ }

        const setProgress = (progress) => {
            cloudBackup.progress = { ...progress, percent: Math.min(100, Math.max(0, progress.percent)) };
        };
        const run = async (task) => {
            if (cloudBackup.busy) return;
            cloudBackup.busy = true;
            try {
                if (!globalThis.crypto?.subtle) throw new Error('当前网页环境不支持云端备份，请用 https 地址打开');
                await task();
            } catch (error) {
                toast(error?.message || '操作失败', 'error', 5000);
            } finally {
                cloudBackup.busy = false;
                cloudBackup.progress = null;
            }
        };

        const openCloudBackup = (mode) => {
            cloudBackup.mode = mode;
        };
        const closeCloudBackup = () => {
            if (!cloudBackup.busy) cloudBackup.mode = '';
        };

        const startCloudBackup = () => run(async () => {
            setProgress({ label: '正在保存当前数据', percent: 0, detail: '' });
            if (!await saveAll()) throw new Error('本地数据未能完整保存，已停止备份');
            const { key, expiresAt, total, skipped, replaced } = await createBackup(setProgress, cloudBackup.key || undefined);
            Object.assign(cloudBackup, { key, expiresAt });
            try {
                localStorage.setItem(LAST_BACKUP_STORAGE_KEY, JSON.stringify({ key, expiresAt }));
            } catch (_) { /* The key is still shown in the dialog. */ }
            const summary = skipped ? `备份完成：共 ${total} 项，其中 ${skipped} 项云端已有，已跳过` : `备份完成：共 ${total} 项`;
            toast(replaced ? `${summary}；旧密钥已作废` : summary, 'success');
        });

        // Reads the backup and merges it at once; the dialog states the rules, the closing message the counts.
        const startCloudRestore = () => run(async () => {
            setProgress({ label: '正在读取备份', percent: 0, detail: '' });
            const plan = await fetchBackup(cloudBackup.restoreKey, setProgress);
            if (!plan.added.length && !plan.replaced.length) {
                toast('备份里的角色卡本机都有且完全相同，无需恢复', 'info');
                return;
            }
            await applyBackup(plan, setProgress);
            const counts = [`新增 ${plan.added.length} 个`, `替换 ${plan.replaced.length} 个`, `跳过 ${plan.skipped.length} 个`]
                .filter(text => !text.includes(' 0 个'));
            setProgress({ label: '恢复完成，正在刷新页面', percent: 100, detail: counts.join('，') });
            toast(`恢复完成：${counts.join('，')}`, 'success', 3000);
            setTimeout(() => location.reload(), 1500);
            // Keeps the dialog locked until the page reloads.
            await new Promise(() => {});
        });

        const copyCloudBackupKey = () => navigator.clipboard.writeText(cloudBackup.key)
            .then(() => toast('密钥已复制', 'success'), () => toast('复制失败，请手动选中密钥复制', 'error'));
        const formatCloudBackupTime = time => new Date(time).toLocaleString('zh-CN', {
            month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'
        });

        return {
            cloudBackup, closeCloudBackup, copyCloudBackupKey, formatCloudBackupTime, openCloudBackup,
            startCloudBackup, startCloudRestore
        };
    };

    window.RPHubCloudBackup = Object.freeze({ useCloudBackup });
})();
