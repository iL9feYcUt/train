// ============================================================
// 発車放送機能 (script2.js)
// ============================================================

// ---- 設定 ----
const MELODY_FILES = {
    20: 'sounds/JRE-IKST-101-01.mp3',
    21: 'sounds/JRE-IKST-104-01.mp3',
    22: 'sounds/JRE-IKST-102-01.mp3',
    23: 'sounds/JRE-IKST-105-01.mp3'
};
const BROADCAST_PLATFORMS = [20, 21, 22, 23];
const BROADCAST_DELAY_MS = 7000; // メロディ開始から放送開始までの遅延
const MELODY_DUCK_LEAD_MS = 2000; // 放送開始の何秒前からメロディを下げるか
const MELODY_DUCK_VOLUME = 0.3;
const MELODY_FADE_MS = 50;

// ---- 状態管理 ----
const broadcastState = {
    scheduled: new Set(),       // スケジュール済みの発車列車ID
    arrivalScheduled: new Set(),// スケジュール済みの到着列車ID
    entryScheduled: new Set(),  // スケジュール済みの入線放送ID
    standingScheduled: new Set(), // スケジュール済みの停車中放送ID
    active: false,              // 放送中フラグ
};

let departureMelodyAudio = null;
let melodyFadeTimer = null;
let melodyRestoreTimer = null;
let activeBroadcastCount = 0;
let departureBroadcastActive = false;
let departureMelodyStartedAt = null;
let pendingMelodySchedules = [];

function markDepartureMelodyStarted() {
    if (departureMelodyStartedAt !== null) return;
    departureMelodyStartedAt = performance.now();
    const schedules = pendingMelodySchedules;
    pendingMelodySchedules = [];
    schedules.forEach(({ callback, delay }) => {
        setTimeout(callback, Math.max(0, delay - (performance.now() - departureMelodyStartedAt)));
    });
}

function scheduleFromMelodyStart(callback, delay) {
    if (departureMelodyStartedAt === null) {
        pendingMelodySchedules.push({ callback, delay });
        return;
    }
    setTimeout(callback, Math.max(0, delay - (performance.now() - departureMelodyStartedAt)));
}

function fadeDepartureMelody(targetVolume) {
    const audio = departureMelodyAudio;
    if (!audio || audio.paused || audio.ended) return;

    if (melodyFadeTimer) clearInterval(melodyFadeTimer);

    const startVolume = audio.volume;
    const startedAt = performance.now();
    melodyFadeTimer = setInterval(() => {
        const progress = Math.min((performance.now() - startedAt) / MELODY_FADE_MS, 1);
        audio.volume = startVolume + (targetVolume - startVolume) * progress;
        if (progress === 1) {
            clearInterval(melodyFadeTimer);
            melodyFadeTimer = null;
        }
    }, 16);
}

// メロディーと重なるすべての放送で音量を下げる。
// すでに始まっている放送は遅らせず、ただちに再生する。
function startWithMelodyDucked(startPlayback) {
    activeBroadcastCount++;
    const audio = departureMelodyAudio;
    if (audio && !audio.paused && !audio.ended) {
        if (melodyRestoreTimer) {
            clearTimeout(melodyRestoreTimer);
            melodyRestoreTimer = null;
        }
        fadeDepartureMelody(MELODY_DUCK_VOLUME);
    }

    startPlayback();
}

function restoreMelodyAfterBroadcast(onFinished) {
    if (onFinished) onFinished();
    activeBroadcastCount = Math.max(0, activeBroadcastCount - 1);
    if (activeBroadcastCount > 0) return;

    melodyRestoreTimer = setTimeout(() => {
        melodyRestoreTimer = null;
        fadeDepartureMelody(1);
    }, MELODY_DUCK_LEAD_MS);
}

// 放送用の各列車を一意に識別するID
function getTrainId(platform, train) {
    return `${platform}_${train.number || train.time || ''}_${train.departureMs || 0}`;
}

// 到着後、最初に発車する同一編成の列車を折り返し先として取得する。
function findReturnTrain(board, arrival) {
    if (!arrival.unban || !arrival.arrivalMs) return null;

    return (board.departures || [])
        .filter((train) =>
            train.unban === arrival.unban &&
            train.departureMs != null &&
            train.departureMs >= arrival.arrivalMs
        )
        .sort((a, b) => a.departureMs - b.departureMs)[0] || null;
}

// ============================================================
// 音声プリロード（初回読み込みラグ対策）
// ============================================================

function preloadAudio(url) {
    try {
        const audio = new Audio();
        audio.preload = 'auto';
        audio.src = url;
        audio.load();
    } catch (e) {
        console.warn('音声プリロード失敗:', url, e);
    }
}

function preloadAllAudio(boards) {
    // 発車メロディをプリロード
    Object.values(MELODY_FILES).forEach(url => preloadAudio(url));

    // 固定フレーズをプリロード
    [
        'COSMOS/行が.mp3',
        'COSMOS/発車いたします.mp3',
        'COSMOS/次は.mp3',
        'COSMOS/とまります.mp3',
        'COSMOS/黄色い点字ブロック.mp3',
        'COSMOS/行と.mp3',
        'COSMOS/name/回送.mp3'
    ].forEach(url => preloadAudio(url));

// 番線関連をプリロード
    BROADCAST_PLATFORMS.forEach(p => {
        preloadAudio(`COSMOS/track_from/${p}.mp3`);
        preloadAudio(`COSMOS/track_of/${p}.mp3`);
        preloadAudio(`COSMOS/track_to/${p}.mp3`);
    });

    [
        'COSMOS/お待たせ致しました.mp3',
        'COSMOS/到着の電車は.mp3',
        'COSMOS/電車は.mp3',
        'COSMOS/折り返し.mp3',
        'COSMOS/行です.mp3',
        'COSMOS/車両の整備.mp3'
    ].forEach(url => preloadAudio(url));

    // 到着放送用の固定フレーズをプリロード
    [
        'COSMOS/COSMOS接近音.mp3',
        'COSMOS/まもなく.mp3',
        'COSMOS/入ります.mp3',
        'COSMOS/この電車は.mp3',
        'COSMOS/当駅止まりです.mp3',
        'COSMOS/折り返し.mp3',
        'COSMOS/回送電車となります.mp3',
        'COSMOS/行となります.mp3'
    ].forEach(url => preloadAudio(url));

    // 列車データから必要な音声をプリロード
    boards.forEach(board => {
        (board.departures || []).forEach(train => {
            if (train.service === '回送') return;

            const serviceNames = (train.service || '').split(/[・·]/).filter(Boolean);
            serviceNames.forEach(name => {
                if (name) preloadAudio(`COSMOS/name/${name}.mp3`);
            });

            const dests = (train.destination || '').split(/[・·]/).filter(Boolean).map(normalizeAudioFileName);
            dests.forEach(d => {
                if (d) preloadAudio(`COSMOS/stations_up/${d}.mp3`);
            });

            // 号数パーツをプリロード
            const digits = extractNumberDigits(train);
            const numParts = buildNoParts(digits.h, digits.t, digits.o);
            numParts.forEach(cands => cands.forEach(url => preloadAudio(url)));

            // 次の停車駅をプリロード
            const next = (train.stops || '').split('・').filter(Boolean)[0];
            if (next) preloadAudio(`COSMOS/next/${normalizeAudioFileName(next)}.mp3`);

            preloadParts(buildTimeParts(train.time));
            preloadParts(buildReturnTrainCarCountParts(train));
            preloadParts(buildReturnTrainDetailParts(train));
        });
    });
}

// 列車番号から百・十・一の位を抽出
function extractNumberDigits(train) {
    const number = train.displayNumber || train.number || '';
    // # 以降は運行上の枝番であり、放送する列車の号数には含めない。
    // 例) 271B#9/7 -> 271号
    const mainNumber = String(number).split('#', 1)[0];
    const matches = mainNumber.match(/[0-9]+/g) || [];
    let digits = '';
    if (matches.length) {
        digits = matches[matches.length - 1].slice(-3).replace(/^0+/, '');
    }
    return {
        h: digits.length >= 3 ? digits[0] : '0',
        t: digits.length >= 2 ? digits[digits.length - 2] : '0',
        o: digits.length >= 1 ? digits[digits.length - 1] : '0'
    };
}

// ============================================================
// 号数パーツ
// ============================================================

function buildNoParts(hund, ten, one) {
    const parts = [];
    const hd = parseInt(hund, 10) || 0;
    const td = parseInt(ten, 10) || 0;
    const od = parseInt(one, 10) || 0;
    const h = hd * 100;
    const t = td * 10;
    const o = od;

    // 特別扱い: ちょうど百の倍数（例:100,200...）
    if (h > 0 && t === 0 && o === 0) {
        parts.push([`COSMOS/no/${h}号.mp3`, `COSMOS/no/${h}.mp3`]);
        return parts;
    }

    // 百の位
    if (h > 0) {
        parts.push([`COSMOS/no/${h}.mp3`, `COSMOS/no/${h}号.mp3`]);
    }

    // 十の位
    if (t > 0) {
        if (o === 0) {
            parts.push([`COSMOS/no/${t}号.mp3`, `COSMOS/no/${t}.mp3`]);
        } else {
            parts.push([`COSMOS/no/${t}.mp3`, `COSMOS/no/${t}号.mp3`]);
        }
    }

    // 一の位（1桁のときは必ず「1号.mp3」のみ。素の1.mp3は存在しないためフォールバックしない）
    if (o > 0) {
        parts.push([`COSMOS/no/${o}号.mp3`]);
    }

    return parts;
}

// ============================================================
// 放送パーツ構築（列車データから）
// ============================================================

// ファイル名の区切り文字を統一する（山形·新庄 -> 山形・新庄）
// 新庄行は新庄.mp3を使用する
function normalizeAudioFileName(name) {
    let n = (name || '').replace(/·/g, '・');
    if (n === '山形・新庄') {
        n = '新庄';
    }
    return n;
}

// 併結列車の各サービスに対応する「最終行先」を取得する。
// 表示上の行先は種別順に並ぶため、複合行先（例: 山形・新庄）は後方の行先が最終行先になる。
// 例) やまびこ・つばさ / 仙台・山形・新庄
//     -> やまびこ: 仙台, つばさ: 新庄
// 例) はやぶさ・こまち / 新函館北斗・秋田
//     -> はやぶさ: 新函館北斗, こまち: 秋田
function getFinalDestinations(serviceText, destination) {
    const serviceNames = (serviceText || '').split(/[・·]/).filter(Boolean);
    const dests = (destination || '').split(/[・·]/).filter(Boolean);
    const result = [];

    serviceNames.forEach((serviceName, index) => {
        // script.js の getServiceTerminals でこのサービスに属する行先を特定する
        const terminals = (typeof getServiceTerminals === 'function')
            ? getServiceTerminals(serviceName)
            : new Set();
        const matched = dests.filter((d) => terminals.has(d));
        // このサービスに属する行先があれば最後のもの（最終行先）を使う
        if (matched.length > 0) {
            result.push(matched[matched.length - 1]);
        } else {
            // 属する行先が特定できない場合は、表示順の該当インデックスをフォールバック
            result.push(dests[index] || '');
        }
    });

    return result;
}

// 併結列車の各サービスに対応する「最終行先」を取得する。
// (既存の getFinalDestinations と同じロジック。script2.js 内で自己完結するよう定義)
function getFinalDestinationsLocal(serviceText, destination) {
    const serviceNames = (serviceText || '').split(/[・·]/).filter(Boolean);
    const dests = (destination || '').split(/[・·]/).filter(Boolean);
    const result = [];

    serviceNames.forEach((serviceName, index) => {
        const terminals = (typeof getServiceTerminals === 'function')
            ? getServiceTerminals(serviceName)
            : new Set();
        const matched = dests.filter((d) => terminals.has(d));
        if (matched.length > 0) {
            result.push(matched[matched.length - 1]);
        } else {
            result.push(dests[index] || '');
        }
    });

    return result;
}

// 東京駅での放送は進行方向前側の編成を先に案内する。
// 到着放送の「入ります」直前だけは buildArrivalIdentityParts で表示順を維持する。
function getForwardServiceIndexes(serviceNames) {
    const forwardOrders = [
        ['つばさ', 'やまびこ'],
        ['こまち', 'はやぶさ']
    ];
    const forwardOrder = forwardOrders.find(order =>
        order.length === serviceNames.length && order.every(name => serviceNames.includes(name))
    );
    return forwardOrder
        ? forwardOrder.map(name => serviceNames.indexOf(name))
        : serviceNames.map((_, index) => index);
}

// 列車名 + 号数 + 行先 のパーツを構築する（発車放送・折り返し後列車の放送で共用）
function getTrainNameNumberDestParts(train) {
    const parts = [];
    const serviceNames = (train.service || '').split(/[・·]/).filter(Boolean);
    // 単独列車でも表示上の行先が「山形・新庄」のように複合することがあるため、
    // サービスごとの最終行先を使う。
    const finalDests = getFinalDestinationsLocal(train.service, train.destination)
        .map(normalizeAudioFileName);
    const digits = extractNumberDigits(train);
    const coupled = serviceNames.length > 1;
    const forwardIndexes = getForwardServiceIndexes(serviceNames);

    if (!coupled) {
        if (serviceNames[0]) parts.push([`COSMOS/name/${serviceNames[0]}.mp3`]);
        const noParts = buildNoParts(digits.h, digits.t, digits.o);
        noParts.forEach(p => parts.push(p));
        if (finalDests[0]) parts.push([`COSMOS/stations_up/${finalDests[0]}.mp3`]);
    } else {
        const firstIndex = forwardIndexes[0];
        const secondIndex = forwardIndexes[1];
        const dest1 = finalDests[firstIndex] || '';
        const dest2 = finalDests[secondIndex] || '';
        const name1 = serviceNames[firstIndex] || '';
        const name2 = serviceNames[secondIndex] || '';

        if (dest1 !== dest2) {
            if (name1) parts.push([`COSMOS/name/${name1}.mp3`]);
            const noPartsA = buildNoParts(digits.h, digits.t, digits.o);
            noPartsA.forEach(p => parts.push(p));
            if (dest1) parts.push([`COSMOS/stations_up/${dest1}.mp3`]);
            parts.push([`COSMOS/行と.mp3`]);

            if (name2) parts.push([`COSMOS/name/${name2}.mp3`]);
            const noPartsB = buildNoParts(digits.h, digits.t, digits.o);
            noPartsB.forEach(p => parts.push(p));
            if (dest2) parts.push([`COSMOS/stations_up/${dest2}.mp3`]);
        } else {
            if (name1) parts.push([`COSMOS/name/${name1}.mp3`]);
            const noPartsA = buildNoParts(digits.h, digits.t, digits.o);
            if (noPartsA.length > 0) {
                const hdA = parseInt(digits.h, 10) || 0;
                const tdA = parseInt(digits.t, 10) || 0;
                const odA = parseInt(digits.o, 10) || 0;
                const numericPartsA = [];
                if (hdA > 0) numericPartsA.push(hdA * 100);
                if (tdA > 0) numericPartsA.push(tdA * 10);
                if (odA > 0) numericPartsA.push(odA);
                if (numericPartsA.length > 0) {
                    const lastNumber = numericPartsA[numericPartsA.length - 1];
                    const lastIdx = noPartsA.length - 1;
                    const candidate = `COSMOS/no/${lastNumber}号と.mp3`;
                    if (noPartsA[lastIdx].indexOf(candidate) === -1) {
                        noPartsA[lastIdx].unshift(candidate);
                    }
                }
            }
            noPartsA.forEach(p => parts.push(p));

            if (name2) parts.push([`COSMOS/name/${name2}.mp3`]);
            const noPartsB = buildNoParts(digits.h, digits.t, digits.o);
            noPartsB.forEach(p => parts.push(p));
            if (dest1) parts.push([`COSMOS/stations_up/${dest1}.mp3`]);
        }
    }

    return parts;
}

function getCosmosPlaybackParts(trackNum, train) {
    const parts = [];
    parts.push([`COSMOS/track_from/${trackNum}.mp3`]);
    const nameNumberDest = getTrainNameNumberDestParts(train);
    nameNumberDest.forEach(p => parts.push(p));
    return parts;
}

function getEnglishNumberDigits(train) {
    const number = train.displayNumber || train.number || '';
    const mainNumber = String(number).split('#', 1)[0];
    const matches = mainNumber.match(/[0-9]+/g) || [];
    const digits = matches.length
        ? matches[matches.length - 1].slice(-3).replace(/^0+(?=\d)/, '')
        : '';
    return digits ? [...digits] : [];
}

// 折り返し旅客列車を案内する英語到着放送を組み立てる。
function buildEnglishArrivalBroadcastParts(platform, train) {
    const parts = [['COSMOS_en/attention.mp3']];
    const serviceNames = (train.service || '').split(/[・·]/).filter(Boolean);
    const destinations = getFinalDestinationsLocal(train.service, train.destination)
        .map(normalizeAudioFileName);
    const serviceIndexes = getForwardServiceIndexes(serviceNames);
    const numberDigits = getEnglishNumberDigits(train);

    serviceIndexes.forEach((serviceIndex, index) => {
        const serviceName = serviceNames[serviceIndex];
        const destination = destinations[serviceIndex];
        if (serviceName) parts.push([`COSMOS_en/name/${serviceName}.mp3`]);
        numberDigits.forEach((digit) => parts.push([`COSMOS_en/no/${digit}.mp3`]));
        if (destination) parts.push([`COSMOS_en/for/${destination}.mp3`]);
        if (index < serviceIndexes.length - 1) parts.push(['COSMOS_en/and.mp3']);
    });

    parts.push(['COSMOS_en/soonarrive.mp3']);
    parts.push([`COSMOS_en/track/${platform}.mp3`]);
    parts.push(['COSMOS_en/safety.mp3']);
    return parts;
}

// ============================================================
// 到着放送パーツ構築
// ============================================================

// 号数パーツを「が」または「と」付きで構築する。
// 例) 122号が -> 100 + 20 + 2号が
//     230号が -> 200 + 30号が
//     122号と -> 100 + 20 + 2号と
function buildArrivalNoParts(hund, ten, one, ending) {
    const parts = [];
    const hd = parseInt(hund, 10) || 0;
    const td = parseInt(ten, 10) || 0;
    const od = parseInt(one, 10) || 0;
    const h = hd * 100;
    const t = td * 10;
    const o = od;

    // ちょうど百の倍数（例: 100,200,300...）
    if (h > 0 && t === 0 && o === 0) {
        parts.push([`COSMOS/no/${h}号${ending}.mp3`, `COSMOS/no/${h}号.mp3`]);
        return parts;
    }

    // 百の位
    if (h > 0) {
        parts.push([`COSMOS/no/${h}.mp3`, `COSMOS/no/${h}号${ending}.mp3`]);
    }

    // 十の位
    if (t > 0) {
        if (o === 0) {
            parts.push([`COSMOS/no/${t}号${ending}.mp3`, `COSMOS/no/${t}.mp3`, `COSMOS/no/${t}号.mp3`]);
        } else {
            parts.push([`COSMOS/no/${t}.mp3`, `COSMOS/no/${t}号${ending}.mp3`]);
        }
    }

    // 一の位
    if (o > 0) {
        parts.push([`COSMOS/no/${o}号${ending}.mp3`, `COSMOS/no/${o}号.mp3`]);
    }

    return parts;
}

// 到着列車の「列車名と号数」パーツを構築する。
// 単独: 列車名 + 号数が  （例: はやぶさ + 10 + 2号が）
// 併結: 列車名1 + 号数と + 列車名2 + 号数が  （例: はやぶさ + 10 + 2号と + こまち + 10 + 2号が）
function buildArrivalIdentityParts(arrival) {
    const parts = [];
    const serviceNames = (arrival.service || '').split(/[・·]/).filter(Boolean);
    const digits = extractNumberDigits(arrival);
    const coupled = serviceNames.length > 1;

    if (!coupled) {
        if (serviceNames[0]) parts.push([`COSMOS/name/${serviceNames[0]}.mp3`]);
        const noParts = buildArrivalNoParts(digits.h, digits.t, digits.o, 'が');
        noParts.forEach(p => parts.push(p));
    } else {
        // 併結列車
        if (serviceNames[0]) parts.push([`COSMOS/name/${serviceNames[0]}.mp3`]);
        const noPartsA = buildArrivalNoParts(digits.h, digits.t, digits.o, 'と');
        noPartsA.forEach(p => parts.push(p));

        if (serviceNames[1]) parts.push([`COSMOS/name/${serviceNames[1]}.mp3`]);
        const noPartsB = buildArrivalNoParts(digits.h, digits.t, digits.o, 'が');
        noPartsB.forEach(p => parts.push(p));
    }

    return parts;
}

// 折り返し後発車時刻を「時」と「分発」に分けてパーツを構築する。
// 例) 9:05 -> 9時 + 5分発
//     11:32 -> 10 + 1時 + 30 + 2分発
//     20:30 -> 20時 + 30分発
// こちらはすべて COSMOS/time/ に入っている。
function buildTimeParts(timeStr) {
    const parts = [];
    if (!timeStr) return parts;
    const [hStr, mStr] = String(timeStr).split(':');
    const h = parseInt(hStr, 10);
    const m = parseInt(mStr, 10);
    if (isNaN(h)) return parts;

// 時の放送。
// 10,20はそれぞれ「10時」「20時」、11〜19は「10+一の位時」、21〜23は「20+一の位時」、
// 1〜9は「{h}時」。
    if (h >= 10 && h < 30) {
        const tens = Math.floor(h / 10) * 10; // 10 or 20
        const ones = h % 10;
        if (ones === 0) {
            // 10時 / 20時（例: 10:20 → 10時.mp3, 20:30 → 20時.mp3）
            parts.push([`COSMOS/time/${tens}時.mp3`]);
        } else {
            // 11〜19 / 21〜23（例: 11:32 → 10.mp3 + 1時.mp3, 21:xx → 20.mp3 + 1時.mp3）
            parts.push([`COSMOS/time/${tens}.mp3`]);
            parts.push([`COSMOS/time/${ones}時.mp3`]);
        }
    } else {
        parts.push([`COSMOS/time/${h}時.mp3`]);
    }

// 分の放送
    if (!isNaN(m) && m > 0) {
        if (m >= 10 && (m % 10) !== 0) {
            // 10の倍数でない端数の分（例: 32 → 30 + 2分発）
            const tens = Math.floor(m / 10) * 10;
            parts.push([`COSMOS/time/${tens}.mp3`]);
            const ones = m % 10;
            parts.push([`COSMOS/time/${ones}分発.mp3`]);
        } else {
            // 10の倍数または1桁の分（例: 20 → 20分発, 5 → 5分発）
            parts.push([`COSMOS/time/${m}分発.mp3`]);
        }
    } else if (!isNaN(m) && m === 0) {
        parts.push([`COSMOS/time/0分発.mp3`]);
    }

    return parts;
}

function preloadParts(parts) {
    parts.forEach(candidates => candidates.forEach(url => preloadAudio(url)));
}

// ============================================================
// 回送電車到着→折り返し旅客列車の到着放送
// ============================================================

function getTrainServiceNames(train) {
    return (train.service || '').split(/[・·]/).filter(Boolean);
}

function getTrainDestinations(train) {
    return getFinalDestinationsLocal(train.service, train.destination)
        .map(normalizeAudioFileName);
}

function getCarCount(train) {
    const match = String(train.carCount || '').match(/\d+/);
    return match ? Number(match[0]) : 0;
}

function hasBaggageE3Car(train) {
    return String(train.shotei || '').includes('E3系');
}

function pushNonSmokingOrBaggageCarNotice(parts, train) {
    if (hasBaggageE3Car(train)) {
        parts.push(['COSMOS/なお.mp3']);
        parts.push(['COSMOS/car/11号車から.mp3']);
        parts.push(['COSMOS/car/17号車には.mp3']);
        parts.push(['COSMOS/car/乗車禁止.mp3']);
        return;
    }
    parts.push(['COSMOS/car/全車両禁煙.mp3']);
}

function isAllReserved(train, serviceName) {
    const remarks = `${train.remarks || ''}${train.remarks2 || ''}`;
    return remarks.includes('全車指定席') ||
        ['はやぶさ', 'こまち', 'つばさ', 'かがやき'].includes(serviceName);
}

const SERIES_BY_SERVICE = Object.freeze({
    'はやぶさ': 'E5/H5',
    'はやて': 'E5/H5',
    'こまち': 'E6',
    'つばさ': 'E8',
    'とき': 'E7/W7',
    'たにがわ': 'E7/W7',
    'かがやき': 'E7/W7',
    'はくたか': 'E7/W7',
    'あさま': 'E7/W7'
});

function getTrainSeries(train, serviceName) {
    if (SERIES_BY_SERVICE[serviceName]) return SERIES_BY_SERVICE[serviceName];

    const formation = `${train.formation || ''}${train.shotei || ''}${train.remarks2 || ''}`;
    const match = formation.match(/(E2|E5|H5|E6|E7|W7|E8)系/);
    if (match) return ['E7', 'W7'].includes(match[1]) ? 'E7/W7' : match[1];

    // 17両のやまびこ・なすのは、グランクラス付きのE5/H5系編成として扱う。
    if (['やまびこ', 'なすの'].includes(serviceName) && getCarCount(train) === 17) return 'E5/H5';
    return '';
}

function hasGranClass(train, serviceName) {
    return ['E5', 'H5', 'E5/H5', 'E7/W7'].includes(getTrainSeries(train, serviceName));
}

function pushCarPart(parts, filename, fallbackFilename) {
    const candidates = [`COSMOS/car/${filename}.mp3`];
    if (fallbackFilename) candidates.push(`COSMOS/car/${fallbackFilename}.mp3`);
    parts.push(candidates);
}

function getServiceStopList(train, serviceName) {
    const source = (train.stopsByService && train.stopsByService[serviceName]) || train.stops || '';
    return source.split('・').filter(Boolean).map(normalizeAudioFileName);
}

function getServiceStops(train, serviceName, destination) {
    const stops = getServiceStopList(train, serviceName);
    const finalIndex = destination ? stops.lastIndexOf(destination) : -1;
    return finalIndex >= 0 ? stops.slice(0, finalIndex) : stops;
}

function pushStopsAndTerminalParts(parts, train, serviceName, destination) {
    const nextStop = getServiceStopList(train, serviceName)[0];
    if (destination && nextStop === destination) {
        parts.push(['COSMOS/終点.mp3']);
        parts.push([`COSMOS/stations_until/${destination}.mp3`]);
        parts.push(['COSMOS/とまりません.mp3']);
        return;
    }

    getServiceStops(train, serviceName, destination).forEach(stop => {
        parts.push([`COSMOS/stations/${stop}.mp3`]);
    });
    parts.push(['COSMOS/終点.mp3']);
    if (destination) parts.push([`COSMOS/next/${destination}.mp3`]);
    parts.push(['COSMOS/とまります.mp3']);
}

function pushFreeSeatParts(parts, remarks) {
    // 「1~8,12~17号車」および「1~8,10号車」のような範囲・単独号車の混在に対応する。
    const ranges = [...String(remarks || '').matchAll(/(\d+)(?:~(\d+))?(?=号車|[,，、]|$)/g)];
    if (!ranges.length) return;

    parts.push(['COSMOS/car/自由席は.mp3']);
    ranges.forEach((range, index) => {
        const [, from, rangeEnd] = range;
        const to = rangeEnd || from;
        // 単独号車には「から」を付けない。
        if (from !== to) pushCarPart(parts, `${from}号車から`);
        if (index < ranges.length - 1) {
            pushCarPart(parts, `${to}号車と`);
        } else {
            pushCarPart(parts, `${to}号車です`);
        }
    });
}

function pushGreenCarGuideParts(parts, greenCars, allReserved) {
    if (!greenCars.length) return;

    parts.push(['COSMOS/car/グリーン車は.mp3']);
    greenCars.forEach((car, index) => {
        const isLast = index === greenCars.length - 1;
        pushCarPart(parts, `${car}号車${isLast && allReserved ? 'です' : isLast ? '' : 'と'}`);
    });
}

function pushStandardCarGuideParts(parts, train, serviceName) {
    const allReserved = isAllReserved(train, serviceName);
    const carCount = getCarCount(train);
    const baggageE3Car = hasBaggageE3Car(train);
    const series = getTrainSeries(train, serviceName);
    const e7W7Series = series === 'E7/W7';
    const granCar = e7W7Series ? 12 : 10;
    // E6系こまち・E8系つばさの単独7両編成は、11〜17号車として案内する。
    const greenCars = baggageE3Car
        ? [9]
        : ['こまち', 'つばさ'].includes(serviceName) && carCount === 7
        ? [11]
        : carCount === 17 && ['はやぶさ', 'やまびこ', 'なすの'].includes(serviceName)
        ? [9, 11]
        : [e7W7Series || carCount === 12 ? 11 : (carCount >= 10 ? 9 : 0)].filter(Boolean);

    if (allReserved) {
        parts.push(['COSMOS/この電車は.mp3']);
        parts.push(['COSMOS/car/全車指定席.mp3']);
    }
    if (hasGranClass(train, serviceName)) {
        parts.push(['COSMOS/car/グランクラスは.mp3']);
        pushCarPart(parts, `${granCar}号車`);
    }
    pushGreenCarGuideParts(parts, greenCars, allReserved);
    if (!allReserved) pushFreeSeatParts(parts, train.remarks);
    pushNonSmokingOrBaggageCarNotice(parts, train);
}

function pushCoupledServiceGuideParts(parts, train, serviceName, destination, fromCar, toCar, allReserved, granCar, greenCar, freeSeatRemarks) {
    parts.push([`COSMOS/name/${serviceName}.mp3`]);
    const digits = extractNumberDigits(train);
    buildNoParts(digits.h, digits.t, digits.o).forEach(part => parts.push(part));
    if (destination) parts.push([`COSMOS/stations_up/${destination}.mp3`]);
    parts.push(['COSMOS/行は.mp3']);
    pushCarPart(parts, `${fromCar}号車から`);
    pushCarPart(parts, `${toCar}号車`);
    pushStopsAndTerminalParts(parts, train, serviceName, destination);
    pushCoupledServiceDetailParts(parts, train, serviceName, allReserved, granCar, greenCar, freeSeatRemarks);
}

function pushCoupledServiceDetailParts(parts, train, serviceName, allReserved, granCar, greenCar, freeSeatRemarks, useThisTrainPhrase = false) {
    if (allReserved) {
        parts.push([useThisTrainPhrase
            ? 'COSMOS/この電車は.mp3'
            : `COSMOS/car/${serviceName}号は.mp3`]);
        parts.push(['COSMOS/car/全車指定席.mp3']);
    }
    if (granCar) {
        parts.push(['COSMOS/car/グランクラスは.mp3']);
        pushCarPart(parts, `${granCar}号車`);
    }
    parts.push(['COSMOS/car/グリーン車は.mp3']);
    // 全車指定席は「○号車です」、自由席がある列車は「○号車」を使用する。
    pushCarPart(parts, `${greenCar}号車${allReserved ? 'です' : ''}`);
    if (freeSeatRemarks) pushFreeSeatParts(parts, freeSeatRemarks);
    pushNonSmokingOrBaggageCarNotice(parts, train);
}

function pushServiceNumberWithHaParts(parts, train) {
    const digits = extractNumberDigits(train);
    const numberParts = buildNoParts(digits.h, digits.t, digits.o);
    const lastPart = numberParts.at(-1);
    const lastNumber = Number(digits.o) || Number(digits.t) * 10 || Number(digits.h) * 100;
    if (lastPart && lastNumber) {
        lastPart.unshift(`COSMOS/no/${lastNumber}号は.mp3`);
    }
    numberParts.forEach(part => parts.push(part));
}

// 停車中放送の併結列車用。編成案内と詳細放送を済ませてから停車駅を案内する。
function pushStandingCoupledServiceGuideParts(parts, train, serviceName, destination, fromCar, toCar, allReserved, granCar, greenCar, freeSeatRemarks) {
    parts.push([`COSMOS/name/${serviceName}.mp3`]);
    const digits = extractNumberDigits(train);
    buildNoParts(digits.h, digits.t, digits.o).forEach(part => parts.push(part));
    if (destination) parts.push([`COSMOS/stations_up/${destination}.mp3`]);
    parts.push(['COSMOS/行は.mp3']);
    pushCarPart(parts, `${fromCar}号車から`);
    pushCarPart(parts, `${toCar}号車`);
    pushCoupledServiceDetailParts(parts, train, serviceName, allReserved, granCar, greenCar, freeSeatRemarks, true);
    parts.push([`COSMOS/name/${serviceName}.mp3`]);
    pushServiceNumberWithHaParts(parts, train);
    pushStopsAndTerminalParts(parts, train, serviceName, destination);
}

function buildReturnTrainDetailParts(train) {
    const parts = [];
    const names = getTrainServiceNames(train);
    const destinations = getTrainDestinations(train);
    const hayabusaIndex = names.indexOf('はやぶさ');
    const komachiIndex = names.indexOf('こまち');
    const yamabikoIndex = names.indexOf('やまびこ');
    const tsubasaIndex = names.indexOf('つばさ');
    const isHayabusaKomachi = hayabusaIndex >= 0 && komachiIndex >= 0;
    const isYamabikoTsubasa = yamabikoIndex >= 0 && tsubasaIndex >= 0;

    if (isHayabusaKomachi) {
        pushCoupledServiceGuideParts(parts, train, names[komachiIndex], destinations[komachiIndex], 11, 17, true, null, 11);
        pushCoupledServiceGuideParts(parts, train, names[hayabusaIndex], destinations[hayabusaIndex], 1, 10, true, 10, 9);
        return parts;
    }
    if (isYamabikoTsubasa) {
        pushCoupledServiceGuideParts(parts, train, names[tsubasaIndex], destinations[tsubasaIndex], 11, 17, true, null, 11);
        pushCoupledServiceGuideParts(parts, train, names[yamabikoIndex], destinations[yamabikoIndex], 1, 10, false, 10, 9, train.remarks);
        return parts;
    }

    const serviceName = names[0] || '';
    const destination = destinations[0] || normalizeAudioFileName((train.destination || '').split(/[・·]/)[0]);
    parts.push(['COSMOS/この電車は.mp3']);
    pushStopsAndTerminalParts(parts, train, serviceName, destination);
    pushStandardCarGuideParts(parts, train, serviceName);
    return parts;
}

// 停車中放送用の詳細案内。単独列車は車内案内を先に流す。
function buildStandingTrainDetailParts(train) {
    const names = getTrainServiceNames(train);
    const destinations = getTrainDestinations(train);
    const isCoupled =
        (names.includes('はやぶさ') && names.includes('こまち')) ||
        (names.includes('やまびこ') && names.includes('つばさ'));

    if (isCoupled) {
        const parts = [];
        const hayabusaIndex = names.indexOf('はやぶさ');
        const komachiIndex = names.indexOf('こまち');
        const yamabikoIndex = names.indexOf('やまびこ');
        const tsubasaIndex = names.indexOf('つばさ');

        if (hayabusaIndex >= 0 && komachiIndex >= 0) {
            pushStandingCoupledServiceGuideParts(parts, train, names[komachiIndex], destinations[komachiIndex], 11, 17, true, null, 11);
            pushStandingCoupledServiceGuideParts(parts, train, names[hayabusaIndex], destinations[hayabusaIndex], 1, 10, true, 10, 9);
        } else {
            pushStandingCoupledServiceGuideParts(parts, train, names[tsubasaIndex], destinations[tsubasaIndex], 11, 17, true, null, 11);
            pushStandingCoupledServiceGuideParts(parts, train, names[yamabikoIndex], destinations[yamabikoIndex], 1, 10, false, 10, 9, train.remarks);
        }
        return parts;
    }

    const parts = [];
    const serviceName = names[0] || '';
    const destination = destinations[0] || normalizeAudioFileName((train.destination || '').split(/[・·]/)[0]);
    pushStandardCarGuideParts(parts, train, serviceName);
    parts.push(['COSMOS/この電車は.mp3']);
    pushStopsAndTerminalParts(parts, train, serviceName, destination);
    return parts;
}

function buildReturnTrainCarCountParts(train) {
    const count = getCarCount(train);
    return count ? [[`COSMOS/car/${count}両編成で.mp3`]] : [];
}

function startReversibleFromNonRevenueArrivalBroadcast(platform, returnTrain) {
    const onBroadcastFinished = () => restoreMelodyAfterBroadcast(() => {
        broadcastState.active = false;
    });
    const parts = [
        ['COSMOS/COSMOS接近音.mp3'],
        [`COSMOS/track_to/${platform}.mp3`]
    ];
    buildTimeParts(returnTrain.time).forEach(part => parts.push(part));
    getTrainNameNumberDestParts(returnTrain).forEach(part => parts.push(part));
    parts.push(['COSMOS/行が.mp3']);
    buildReturnTrainCarCountParts(returnTrain).forEach(part => parts.push(part));
    parts.push(['COSMOS/まいります.mp3']);
    buildReturnTrainDetailParts(returnTrain).forEach(part => parts.push(part));
    parts.push(['COSMOS/まもなく.mp3']);
    parts.push([`COSMOS/track_to/${platform}.mp3`]);
    getTrainNameNumberDestParts(returnTrain).forEach(part => parts.push(part));
    parts.push(['COSMOS/行が.mp3']);
    buildReturnTrainCarCountParts(returnTrain).forEach(part => parts.push(part));
    parts.push(['COSMOS/まいります.mp3']);
    parts.push(['COSMOS/黄色い点字ブロック.mp3']);
    buildEnglishArrivalBroadcastParts(platform, returnTrain).forEach(part => parts.push(part));

    broadcastState.active = true;
    startWithMelodyDucked(() => playPartsWithFallbacks(parts, onBroadcastFinished));
}

// ============================================================
// 到着放送再生
// ============================================================

// 到着放送を再生する。
// pattern 1: 旅客列車到着 → 折り返し旅客列車
// pattern 2: 旅客列車到着 → 回送電車または不明
function startArrivalBroadcast(platform, arrival, returnTrain) {
    // pattern 3: 回送電車到着 → 折り返し旅客列車
    if (arrival.service === '回送' && returnTrain && returnTrain.service !== '回送') {
        startReversibleFromNonRevenueArrivalBroadcast(platform, returnTrain);
        return;
    }

    const onBroadcastFinished = () => restoreMelodyAfterBroadcast(() => {
        broadcastState.active = false;
    });

    const parts = [];
    // 接近音
    parts.push(['COSMOS/COSMOS接近音.mp3']);
    // まもなく
    parts.push(['COSMOS/まもなく.mp3']);
    // 番線
    parts.push([`COSMOS/track_to/${platform}.mp3`]);
    // 到着の列車名と号数
    const identityParts = buildArrivalIdentityParts(arrival);
    identityParts.forEach(p => parts.push(p));
    // 入ります
    parts.push(['COSMOS/入ります.mp3']);
    // この電車は
    parts.push(['COSMOS/この電車は.mp3']);
    // 当駅止まりです
    parts.push(['COSMOS/当駅止まりです.mp3']);
    // 黄色い点字ブロック
    parts.push(['COSMOS/黄色い点字ブロック.mp3']);
    // この電車は
    parts.push(['COSMOS/この電車は.mp3']);
    // 折り返し
    parts.push(['COSMOS/折り返し.mp3']);

    if (returnTrain && returnTrain.service !== '回送') {
        // pattern 1: 折り返し後発車時刻 + 折り返し後列車名号数行先 + 行となります
        const timeParts = buildTimeParts(returnTrain.time);
        timeParts.forEach(p => parts.push(p));
        const returnTrainParts = getTrainNameNumberDestParts(returnTrain);
        returnTrainParts.forEach(p => parts.push(p));
        parts.push(['COSMOS/行となります.mp3']);
        buildEnglishArrivalBroadcastParts(platform, returnTrain).forEach(p => parts.push(p));
    } else {
        // pattern 2: 回送電車となります
        parts.push(['COSMOS/回送電車となります.mp3']);
    }

    broadcastState.active = true;
    startWithMelodyDucked(() => playPartsWithFallbacks(parts, onBroadcastFinished));
}

// ============================================================
// 到着時刻の監視
// ============================================================

// 入線放送は、同じ編成番号の旅客列車が折り返す場合に行う。
function startEntryBroadcast(platform, arrival, returnTrain) {
    if (!returnTrain || returnTrain.service === '回送') return;

    const parts = [
        ['COSMOS/お待たせ致しました.mp3'],
        [`COSMOS/track_to/${platform}.mp3`],
        ['COSMOS/到着の電車は.mp3']
    ];  
    // 回送到着の場合は「折り返し」を流さない。
    if (arrival.service !== '回送') parts.push(['COSMOS/折り返し.mp3']);
    buildTimeParts(returnTrain.time).forEach(part => parts.push(part));
    getTrainNameNumberDestParts(returnTrain).forEach(part => parts.push(part));
    parts.push([arrival.service !== '回送'
        ? 'COSMOS/行となります.mp3'
        : 'COSMOS/行です.mp3']);
    // 車両の整備案内は旅客列車からの折り返し時のみ流す。
    if (arrival.service !== '回送') parts.push(['COSMOS/車両の整備.mp3']);

    startWithMelodyDucked(() => playPartsWithFallbacks(parts, () => {
        restoreMelodyAfterBroadcast();
    }));
}

function checkArrivals(boards) {
    const now = getCurrentTimeMs();
    boards.forEach(board => {
        const platform = board.platform;
        (board.arrivalTrains || []).forEach(arrival => {
            const arrivalMs = arrival.arrivalMs;
            if (!arrivalMs) return;

            const arrivalId = getTrainId(platform, arrival);
            const msUntilArrival = arrivalMs - now;

            // 入線放送は到着25秒前に開始する。到着放送とは別に予約する。
            if (!broadcastState.entryScheduled.has(arrivalId) && msUntilArrival <= 120000 && msUntilArrival >= 0) {
                broadcastState.entryScheduled.add(arrivalId);
                const entryDelay = Math.max(0, arrivalMs - 25000 - now);
                setTimeout(() => {
                    const returnTrain = findReturnTrain(board, arrival);
                    startEntryBroadcast(platform, arrival, returnTrain);
                }, entryDelay);
            }

            if (broadcastState.arrivalScheduled.has(arrivalId)) return;

            // 到着150秒前になったらスケジュール
            if (msUntilArrival <= 150000 && msUntilArrival > 0) {
                broadcastState.arrivalScheduled.add(arrivalId);

                // 到着150秒前に開始
                const startAt = arrivalMs - 150000;
                const delay = Math.max(0, startAt - now);

                setTimeout(() => {
                    // unban で折り返し列車を照合
                    const returnTrain = findReturnTrain(board, arrival);
                    startArrivalBroadcast(platform, arrival, returnTrain);
                }, delay);
            }
        });
    });
}

// ============================================================
// 音声再生ヘルパー
// ============================================================

// 各パートは候補配列（存在しない場合は次の候補へフォールバック）
function playPartsWithFallbacks(parts, onFinished) {
    let idx = 0;
    let stopped = false;

    function stop() {
        stopped = true;
        if (onFinished) onFinished();
    }

    function playPart(partCandidates) {
        if (stopped) return;
        if (!partCandidates || partCandidates.length === 0) { nextPart(); return; }
        let candIndex = 0;
        const audio = document.createElement('audio');
        audio.className = 'broadcast-audio';
        audio.autoplay = false;
        audio.preload = 'auto';

        function tryCandidate() {
            if (stopped) return;
            if (candIndex >= partCandidates.length) { nextPart(); return; }
            const url = partCandidates[candIndex];
            audio.src = url;
            // エラーなら次の候補へ
            audio.onerror = function () { candIndex++; tryCandidate(); };
            audio.onended = function () { try { audio.remove(); } catch (e) {} nextPart(); };
            // 再生可能になれば再生
            audio.oncanplaythrough = function () {
                audio.play().catch(() => { nextPart(); });
            };
            // 読み込み開始してみる
            audio.load();
            // タイムアウト: 読み込めなければ次へ（1.5s）
            setTimeout(() => {
                if (!audio.duration || isNaN(audio.duration)) {
                    candIndex++;
                    tryCandidate();
                }
            }, 1500);
        }

        tryCandidate();
    }

    function nextPart() {
        idx++;
        if (idx > parts.length - 1) {
            if (onFinished) onFinished();
            return;
        }
        playPart(parts[idx]);
    }

    // start
    if (parts.length === 0) { if (onFinished) onFinished(); return; }
    idx = 0;
    playPart(parts[0]);
}

// 固定フレーズを順次再生
function playFixedPhrases(nextStation, onFinished) {
    const seq = [];
    if (nextStation) {
        seq.push(
            'COSMOS/行が.mp3',
            'COSMOS/発車いたします.mp3',
            'COSMOS/次は.mp3',
            `COSMOS/next/${nextStation}.mp3`,
            'COSMOS/とまります.mp3',
            'COSMOS/黄色い点字ブロック.mp3'
        );
    } else {
        seq.push(
            'COSMOS/行が.mp3',
            'COSMOS/発車いたします.mp3'
        );
    }

    let i = 0;
    function playNext() {
        if (i >= seq.length) { if (onFinished) onFinished(); return; }
        const a = document.createElement('audio');
        a.className = 'broadcast-audio';
        a.autoplay = true;
        a.src = seq[i];
        a.onended = function () { try { a.remove(); } catch (e) {} i++; playNext(); };
        a.onerror = function () { try { a.remove(); } catch (e) {} i++; playNext(); };
        document.body.appendChild(a);
        a.load();
    }
    playNext();
}

// ============================================================
// 発車メロディ再生
// ============================================================

// 0.5〜3.0コーラスのランダム
function getRandomChoruses() {
    return 0.5 + Math.random() * 2.5;
}

function playDepartureMelody(platform, onComplete) {
    const url = MELODY_FILES[platform];
    if (!url) { markDepartureMelodyStarted(); onComplete(); return; }

    const choruses = getRandomChoruses();
    const audio = new Audio(url);
    audio.preload = 'auto';
    audio.loop = true; // 複数コーラスの場合にループ
    audio.volume = 1;
    departureMelodyStartedAt = null;
    pendingMelodySchedules = [];
    departureMelodyAudio = audio;

    let completed = false;
    let playbackStarted = false;
    const notifyStarted = () => {
        if (playbackStarted) return;
        playbackStarted = true;
        markDepartureMelodyStarted();
    };
    const finish = () => {
        if (completed) return;
        completed = true;
        if (departureMelodyAudio === audio) {
            departureMelodyAudio = null;
            if (melodyFadeTimer) {
                clearInterval(melodyFadeTimer);
                melodyFadeTimer = null;
            }
            if (melodyRestoreTimer) {
                clearTimeout(melodyRestoreTimer);
                melodyRestoreTimer = null;
            }
        }
        try { audio.pause(); } catch (e) {}
        try { audio.remove(); } catch (e) {}
        onComplete();
    };

    const startPlayback = () => {
        const duration = audio.duration;
        if (!duration || isNaN(duration)) { notifyStarted(); finish(); return; }
        audio.play().catch(() => {
            notifyStarted();
            finish();
        });
        // 入線放送などがすでに流れている場合も、メロディ開始時から減衰する。
        if (activeBroadcastCount > 0) fadeDepartureMelody(MELODY_DUCK_VOLUME);
        // 指定コーラス数分の再生時間で停止
        setTimeout(finish, duration * choruses * 1000);
    };

    // `play()` is not the audible start time on every output device.
    audio.addEventListener('playing', notifyStarted, { once: true });
    audio.onloadedmetadata = startPlayback;
    audio.onerror = function () { notifyStarted(); finish(); };

    // メタデータが既に読み込まれている場合（プリロード済み）
    if (audio.readyState >= 1) {
        startPlayback();
    } else {
        audio.load();
    }
}

// ============================================================
// 放送開始
// ============================================================

function startBroadcast(platform, train) {
    // 停車中放送などとは独立して、発車放送は必ず開始する。
    // 同じ発車放送だけは重複させない。
    if (departureBroadcastActive) return;
    departureBroadcastActive = true;

    // 発車メロディを再生（独立して流れる）
    playDepartureMelody(platform, () => {
        // メロディ終了時の処理（何もしない）
    });

    // 放送開始2秒前に、発車メロディーを0.5秒かけて50%まで下げる。
    scheduleFromMelodyStart(() => fadeDepartureMelody(MELODY_DUCK_VOLUME),
        Math.max(0, BROADCAST_DELAY_MS - MELODY_DUCK_LEAD_MS));

    // メロディ開始から6.5秒後に放送開始
    scheduleFromMelodyStart(() => {
        if (!departureBroadcastActive) return;

        const onBroadcastFinished = () => {
            departureBroadcastActive = false;
            // 放送終了2秒後に、メロディーを0.5秒かけて通常音量へ戻す。
            restoreMelodyAfterBroadcast();
        };

        // 発車放送も共通の重複管理に登録する。
        const startAnnouncementPlayback = (playback) => {
            startWithMelodyDucked(playback);
        };

        if (train.service === '回送') {
            // 回送列車の放送
            const parts = [
                [`COSMOS/track_of/${platform}.mp3`],
                [`COSMOS/name/回送.mp3`]
            ];
            startAnnouncementPlayback(() => playPartsWithFallbacks(parts, onBroadcastFinished));
        } else {
            // 一般列車の放送
            const parts = getCosmosPlaybackParts(platform, train);
            const nextStation = normalizeAudioFileName((train.stops || '').split('・').filter(Boolean)[0] || '');
            startAnnouncementPlayback(() => playPartsWithFallbacks(parts, () => {
                playFixedPhrases(nextStation, onBroadcastFinished);
            }));
        }
    }, BROADCAST_DELAY_MS);
}

// ============================================================
// 発車時刻の監視
// ============================================================

// 停車中放送：旅客列車の発車4分前に、発車時刻と詳細案内を放送する。
function startStandingBroadcast(platform, train) {
    if (broadcastState.active) return;

    const onBroadcastFinished = () => restoreMelodyAfterBroadcast(() => {
        broadcastState.active = false;
    });
    const parts = [
        [`COSMOS/track_of/${platform}.mp3`],
        ['COSMOS/電車は.mp3']
    ];
    buildTimeParts(train.time).forEach(part => parts.push(part));
    getTrainNameNumberDestParts(train).forEach(part => parts.push(part));
    parts.push(['COSMOS/行です.mp3']);
    buildStandingTrainDetailParts(train).forEach(part => parts.push(part));

    broadcastState.active = true;
    startWithMelodyDucked(() => playPartsWithFallbacks(parts, onBroadcastFinished));
}

function checkStandingBroadcasts(boards) {
    const now = getCurrentTimeMs();
    boards.forEach(board => {
        const platform = board.platform;
        (board.departures || []).forEach(train => {
            if (!train.departureMs || train.service === '回送') return;

            const trainId = getTrainId(platform, train);
            if (broadcastState.standingScheduled.has(trainId)) return;

            const msUntilDeparture = train.departureMs - now;
            if (msUntilDeparture <= 240000 && msUntilDeparture > 0) {
                broadcastState.standingScheduled.add(trainId);
                const delay = Math.max(0, train.departureMs - 240000 - now);
                setTimeout(() => startStandingBroadcast(platform, train), delay);
            }
        });
    });
}

function checkDepartures(boards) {
    const now = getCurrentTimeMs();
    boards.forEach(board => {
        const platform = board.platform;
        (board.departures || []).forEach(train => {
            const departureMs = train.departureMs;
            if (!departureMs) return;

            const trainId = getTrainId(platform, train);
            if (broadcastState.scheduled.has(trainId)) return;

            const msUntilDeparture = departureMs - now;

            // 発車60秒前になったらスケジュール
            if (msUntilDeparture <= 60000 && msUntilDeparture > 0) {
                broadcastState.scheduled.add(trainId);

                // 60秒前〜30秒前のランダムなタイミングで開始
                const startAt = departureMs - (30000 + Math.random() * 30000);
                const delay = Math.max(0, startAt - now);

                setTimeout(() => {
                    startBroadcast(platform, train);
                }, delay);
            }
        });
    });
}

// ============================================================
// 音声有効化ボタン（自動再生ブロック対策）
// ============================================================

function createEnableAudioButton() {
    // 既に存在する場合は何もしない
    if (document.getElementById('enable-audio-btn')) return;

    const btn = document.createElement('button');
    btn.id = 'enable-audio-btn';
    btn.textContent = '🔊 音声を有効にする';
    btn.style.cssText = `
        position: fixed;
        top: 20px;
        left: 20px;
        z-index: 99999;
        padding: 10px 20px;
        font-size: 16px;
        background: #ffffff;
        color: #000000;
        cursor: pointer;
        opacity: 1;
    `;
    btn.addEventListener('click', () => {
        // 音声を有効化（ダミー再生でユーザー操作として認識させる）
        const silent = new Audio();
        silent.volume = 0;
        silent.play().catch(() => {});
        // ボタンを消す
        btn.remove();
    });
    document.body.appendChild(btn);
}

// ============================================================
// 初期化
// ============================================================

let broadcastInitialized = false;
let broadcastBoards = [];

function initBroadcast(boards) {
    broadcastBoards = boards;
    if (broadcastInitialized) return;
    broadcastInitialized = true;

// 全音声をプリロード（初回読み込みラグ対策）
    preloadAllAudio(boards);

    // 発車時刻を監視
    setInterval(() => checkDepartures(broadcastBoards), 1000);

    // 停車中放送を監視（発車5分前から放送）
    setInterval(() => checkStandingBroadcasts(broadcastBoards), 1000);

    // 到着時刻を監視（到着120秒前から到着放送）
    setInterval(() => checkArrivals(broadcastBoards), 1000);
}

// window に公開
window.initBroadcast = initBroadcast;

// script2.js が読み込まれた時点で即座にボタンを表示する
// （script.js の initBroadcast 呼び出しを待たずに、確実に表示されるようにする）
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', createEnableAudioButton);
} else {
    createEnableAudioButton();
}
