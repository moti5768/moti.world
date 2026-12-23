"use strict";

/* ======================================================
   【予約ブロックTickスケジューラ】(world/tick_scheduler.js)
   - Minecraft Java Edition LevelTicks / TickPriority 準拠
   - 同一座標・同一種別の二重登録抑止（クロック倍速防止）
   - アンロードチャンクの保留キュー＆再ロード時自動復帰
   - セーブ＆ロード (exportState / importState) 対応
   ====================================================== */

/**
 * ワールド座標 (wx, wy, wz) を 48bit 安全整数キーへパック（±524,288ブロックまで衝突ゼロ・ゼロGC）
 */
export function encodeWorldBlockKey(wx, wy, wz) {
    const ox = (wx + 524288) & 0xFFFFF;
    const oz = (wz + 524288) & 0xFFFFF;
    const oy = wy & 0xFF;
    return ox * 268435456 + (((oz << 8) | oy) >>> 0);
}

export function createTickScheduler(deps) {
    const {
        chunkHeight = 256,
        encodeChunkKey,
        isChunkKeyLoaded,
        canActivateChunk = null,
        getWorldTickCount,
        getIsInsideWorldTick
    } = deps;

    function isChunkReady(cx, cz) {
        if (typeof canActivateChunk === "function") {
            return !!canActivateChunk(cx, cz);
        }
        return !!isChunkKeyLoaded(encodeChunkKey(cx, cz));
    }

    const MAX_TICKS_PER_STEP = 65536;  // Java Edition 1.10.2 WorldServer#tickUpdates 準拠
    const buckets = new Map();         // Map<targetTick, Array<Task>>
    const activeByCoord = new Map();   // Map<coordKey, Array<Task>>（高速キャンセル＆重複抑制用）
    const deferredByChunk = new Map(); // Map<chunkKey, Array<SerializedTask>>（未ロードチャンクの保留Tick）
    const handlers = new Map();        // Map<type, Function(task, currentTick)>
    const taskPool = [];
    let pendingCount = 0;
    let nextDeferSeq = 0;

    function allocTask(x, y, z, targetTick, type, priority, payload, coordKey) {
        if (taskPool.length > 0) {
            const t = taskPool.pop();
            t.x = x; t.y = y; t.z = z;
            t.targetTick = targetTick;
            t.type = type;
            t.priority = priority;
            t.payload = payload;
            t.coordKey = coordKey;
            t.cancelled = false;
            return t;
        }
        return { x, y, z, targetTick, type, priority, payload, coordKey, cancelled: false };
    }

    function releaseTask(t) {
        t.type = null;
        t.cancelled = true;
        if (taskPool.length < 2048) taskPool.push(t);
    }

    function deferTaskForChunk(chunkKey, x, y, z, delay, type, priority, payload) {
        let list = deferredByChunk.get(chunkKey);
        if (!list) {
            list = [];
            deferredByChunk.set(chunkKey, list);
        }
        for (let i = 0; i < list.length; i++) {
            const item = list[i];
            if (item.x === x && item.y === y && item.z === z && item.type === type) {
                return;
            }
        }
        list.push({ x, y, z, delay: delay > 1 ? (delay | 0) : 1, type, priority: priority | 0, payload: payload | 0, seq: nextDeferSeq++ });
    }

    function enqueueActiveTask(x, y, z, targetTick, type, priority, payload) {
        const coordKey = encodeWorldBlockKey(x, y, z);
        let coordList = activeByCoord.get(coordKey);
        if (!coordList) {
            coordList = [];
            activeByCoord.set(coordKey, coordList);
        }

        const task = allocTask(x, y, z, targetTick, type, priority, payload, coordKey);
        coordList.push(task);

        let bucket = buckets.get(targetTick);
        if (!bucket) {
            bucket = [];
            buckets.set(targetTick, bucket);
        }
        bucket.push(task);
        pendingCount++;
    }

    const scheduler = {
        get pendingCount() {
            return pendingCount;
        },

        registerHandler(type, fn) {
            handlers.set(type, fn);
        },

        hasScheduled(wx, wy, wz, type = null) {
            const x = wx | 0, y = wy | 0, z = wz | 0;
            const coordKey = encodeWorldBlockKey(x, y, z);
            const coordList = activeByCoord.get(coordKey);
            if (coordList) {
                for (let i = 0; i < coordList.length; i++) {
                    const existing = coordList[i];
                    if (!existing.cancelled && (type === null || existing.type === type)) {
                        return true;
                    }
                }
            }
            const defList = deferredByChunk.get(encodeChunkKey(x >> 4, z >> 4));
            if (defList) {
                for (let i = 0; i < defList.length; i++) {
                    const item = defList[i];
                    if (item.x === x && item.y === y && item.z === z && (type === null || item.type === type)) {
                        return true;
                    }
                }
            }
            return false;
        },

        schedule(wx, wy, wz, delayTicks, type, priority = 0, payload = 0) {
            const x = wx | 0, y = wy | 0, z = wz | 0;
            if (y < 0 || y >= chunkHeight) return;

            const delay = delayTicks > 1 ? (delayTicks | 0) : 1;
            const cx = x >> 4;
            const cz = z >> 4;
            const chunkKey = encodeChunkKey(cx, cz);

            if (scheduler.hasScheduled(x, y, z, type)) return;

            if (!isChunkReady(cx, cz)) {
                deferTaskForChunk(chunkKey, x, y, z, delay, type, priority, payload);
                return;
            }

            const worldTickCount = getWorldTickCount();
            const baseTick = getIsInsideWorldTick() ? worldTickCount : (worldTickCount + 1);
            enqueueActiveTask(x, y, z, baseTick + delay, type, priority, payload);
        },

        cancelAt(wx, wy, wz, type = null) {
            const x = wx | 0, y = wy | 0, z = wz | 0;
            const coordKey = encodeWorldBlockKey(x, y, z);
            const coordList = activeByCoord.get(coordKey);
            if (coordList) {
                for (let i = coordList.length - 1; i >= 0; i--) {
                    const task = coordList[i];
                    if (type === null || task.type === type) {
                        if (!task.cancelled) {
                            task.cancelled = true;
                            if (pendingCount > 0) pendingCount--;
                        }
                        coordList.splice(i, 1);
                    }
                }
                if (coordList.length === 0) activeByCoord.delete(coordKey);
            }

            // 未ロード保留キュー内の該当座標も同時にキャンセル（ゴースト発火防止）
            const chunkKey = encodeChunkKey(x >> 4, z >> 4);
            const defList = deferredByChunk.get(chunkKey);
            if (defList) {
                for (let i = defList.length - 1; i >= 0; i--) {
                    const d = defList[i];
                    if (d.x === x && d.y === y && d.z === z && (type === null || d.type === type)) {
                        defList.splice(i, 1);
                    }
                }
                if (defList.length === 0) deferredByChunk.delete(chunkKey);
            }
        },

        // 解凍は processTick 先頭(isInsideWorldTick=true)へ一本化し、Tick内外の1gtズレと片側先行発火を防止
        onChunkLoaded() { },

        exportState() {
            const worldTickCount = getWorldTickCount();
            const out = [];
            for (const bucket of buckets.values()) {
                for (let i = 0; i < bucket.length; i++) {
                    const t = bucket[i];
                    if (t.cancelled || !t.type) continue;
                    const delay = t.targetTick - worldTickCount;
                    out.push({
                        x: t.x,
                        y: t.y,
                        z: t.z,
                        delay: delay > 1 ? delay : 1,
                        type: t.type,
                        priority: t.priority,
                        payload: t.payload
                    });
                }
            }
            if (deferredByChunk.size > 0) {
                const deferredAll = [];
                for (const list of deferredByChunk.values()) {
                    for (let i = 0; i < list.length; i++) {
                        deferredAll.push(list[i]);
                    }
                }
                if (deferredAll.length > 1) {
                    deferredAll.sort((a, b) => a.seq - b.seq);
                }
                for (let i = 0; i < deferredAll.length; i++) {
                    const d = deferredAll[i];
                    out.push({
                        x: d.x,
                        y: d.y,
                        z: d.z,
                        delay: d.delay,
                        type: d.type,
                        priority: d.priority,
                        payload: d.payload
                    });
                }
            }
            return out;
        },

        importState(savedTicks) {
            if (!Array.isArray(savedTicks)) return;
            for (let i = 0; i < savedTicks.length; i++) {
                const item = savedTicks[i];
                if (!item || typeof item.type !== "string") continue;
                const x = item.x | 0, y = item.y | 0, z = item.z | 0;
                const delay = item.delay > 1 ? (item.delay | 0) : 1;
                const cx = x >> 4;
                const cz = z >> 4;
                const chunkKey = encodeChunkKey(cx, cz);

                if (isChunkReady(cx, cz)) {
                    scheduler.schedule(x, y, z, delay, item.type, item.priority | 0, item.payload | 0);
                } else {
                    deferTaskForChunk(chunkKey, x, y, z, delay, item.type, item.priority | 0, item.payload | 0);
                }
            }
        },

        processTick(currentTick) {
            // 保留中のTickを連結チャンク単位で一斉解凍（境界跨ぎ回路の片側先行起動と1gtズレを根絶）
            if (deferredByChunk.size > 0) {
                const readyKeys = new Set();
                const coordsByKey = new Map();
                for (const [chunkKey, list] of deferredByChunk.entries()) {
                    if (!list || list.length === 0) {
                        deferredByChunk.delete(chunkKey);
                        continue;
                    }
                    const sample = list[0];
                    const cx = sample.x >> 4;
                    const cz = sample.z >> 4;
                    coordsByKey.set(chunkKey, [cx, cz]);
                    if (isChunkReady(cx, cz)) {
                        readyKeys.add(chunkKey);
                    }
                }

                if (readyKeys.size > 0) {
                    const visited = new Set();
                    const toRelease = [];

                    for (const startKey of readyKeys) {
                        if (visited.has(startKey)) continue;
                        const group = [startKey];
                        visited.add(startKey);
                        let allReady = true;

                        for (let g = 0; g < group.length; g++) {
                            const curKey = group[g];
                            if (!readyKeys.has(curKey)) allReady = false;
                            const coord = coordsByKey.get(curKey);
                            if (!coord) continue;
                            const cx = coord[0];
                            const cz = coord[1];

                            for (let dx = -1; dx <= 1; dx++) {
                                for (let dz = -1; dz <= 1; dz++) {
                                    if (dx === 0 && dz === 0) continue;
                                    const nKey = encodeChunkKey(cx + dx, cz + dz);
                                    if (visited.has(nKey) || !deferredByChunk.has(nKey)) continue;
                                    // 描画距離外の未ロードチャンクには引きずられず、ロード済み連結チャンク同士のみ足並みを揃える
                                    if (!isChunkKeyLoaded(nKey)) continue;
                                    visited.add(nKey);
                                    group.push(nKey);
                                }
                            }
                        }

                        if (allReady) {
                            for (let g = 0; g < group.length; g++) {
                                toRelease.push(group[g]);
                            }
                        }
                    }

                    if (toRelease.length > 0) {
                        const releasedItems = [];
                        for (let i = 0; i < toRelease.length; i++) {
                            const k = toRelease[i];
                            const list = deferredByChunk.get(k);
                            deferredByChunk.delete(k);
                            if (!list) continue;
                            for (let j = 0; j < list.length; j++) {
                                releasedItems.push(list[j]);
                            }
                        }
                        if (releasedItems.length > 1) {
                            releasedItems.sort((a, b) => a.seq - b.seq);
                        }
                        for (let i = 0; i < releasedItems.length; i++) {
                            const item = releasedItems[i];
                            if (item.y < 0 || item.y >= chunkHeight) continue;
                            if (scheduler.hasScheduled(item.x, item.y, item.z, item.type)) continue;
                            // delay=1 は今この currentTick で即実行し、PistonEngine の残Tickと 0gt 同期させる
                            const delay = item.delay > 1 ? (item.delay | 0) : 1;
                            enqueueActiveTask(item.x, item.y, item.z, currentTick + delay - 1, item.type, item.priority, item.payload);
                        }
                    }
                }
            }

            const bucket = buckets.get(currentTick);
            if (!bucket) return;
            buckets.delete(currentTick);

            if (bucket.length > 1) {
                bucket.sort((a, b) => a.priority - b.priority);
            }

            const limit = bucket.length < MAX_TICKS_PER_STEP ? bucket.length : MAX_TICKS_PER_STEP;
            for (let i = 0; i < limit; i++) {
                const task = bucket[i];
                if (!task.cancelled) {
                    if (pendingCount > 0) pendingCount--;
                    const coordList = activeByCoord.get(task.coordKey);
                    if (coordList) {
                        const idx = coordList.indexOf(task);
                        if (idx !== -1) coordList.splice(idx, 1);
                        if (coordList.length === 0) activeByCoord.delete(task.coordKey);
                    }

                    const cx = task.x >> 4;
                    const cz = task.z >> 4;
                    const chunkKey = encodeChunkKey(cx, cz);
                    if (!isChunkReady(cx, cz)) {
                        deferTaskForChunk(chunkKey, task.x, task.y, task.z, 1, task.type, task.priority, task.payload);
                    } else {
                        const handler = handlers.get(task.type);
                        if (handler) handler(task, currentTick);
                    }
                }
                releaseTask(task);
            }

            if (bucket.length > limit) {
                const nextTick = currentTick + 1;
                let nextBucket = buckets.get(nextTick);
                if (!nextBucket) {
                    nextBucket = [];
                    buckets.set(nextTick, nextBucket);
                }
                for (let i = limit; i < bucket.length; i++) {
                    const overflowTask = bucket[i];
                    if (!overflowTask.cancelled) {
                        overflowTask.targetTick = nextTick;
                        nextBucket.push(overflowTask);
                    } else {
                        releaseTask(overflowTask);
                    }
                }
            }
        },

        clear() {
            for (const bucket of buckets.values()) {
                for (let i = 0; i < bucket.length; i++) releaseTask(bucket[i]);
            }
            buckets.clear();
            activeByCoord.clear();
            deferredByChunk.clear();
            pendingCount = 0;
            nextDeferSeq = 0;
        }
    };

    return scheduler;
}