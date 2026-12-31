# Agotamiento 5x: un solo archivo para el paper de eficiencia (MODE=paper) y el live de la variante B (MODE=live).
#
# Pedido de Jose (25 dic 2026): "prefiero que agotamiento tenga su propio capital. crea el live e inicia una nueva version de
# agotamiento paper enfocado en maximizar la eficiencia de capital". Antes: "esta bien si son 100 pero el resultado tiene que
# emular perfectamente al paper".
#
# Motor = paper-agotamiento v2.1 (doc 131 del proyecto), sin cambios en las reglas: pivote con 36 velas de 5 min a cada lado más
# alto/bajo que el anterior (36–400 velas), vela del pivote con rango ≥ 2x su promedio de 20 y volumen en dólares ≤ 0.5x el del
# pivote anterior; entrada en la apertura de la vela siguiente a la confirmación; stop 0.1 % más allá del pivote (descarta > 6 %);
# salida a las 144 velas (12 h); filtro BTC 24 h (largos solo si BTC sube, cortos solo si baja); 1 entrada por vela; una posición
# por moneda; nocional = equity cerrada × 5 / lugares.
#
# MODE=live: corre la réplica exacta de la variante B del paper desde INICIO_MS (21 dic 21:35 MX) y copia en Hyperliquid cada
# ENTRADA y CIERRE que la réplica hace desde que la cuenta recibió dinero. Mismo % del capital por operación (2.5x de la equity
# cerrada de la cuenta). Stop vigilado por el bot cada pocos segundos al precio del paper + stop de emergencia en Hyperliquid 2 %
# más allá (por si el bot se cae). Cuenta propia derivada de PRIVATE_KEY con la etiqueta "agotamiento" (nadie guarda otra
# llave); sin volumen: al reiniciar reconstruye la réplica y cuadra con las posiciones de Hyperliquid.
#
# MODE=paper: variantes para medir eficiencia de capital (uso promedio del capital y tiempo con posición), incluida B0 = B igual.
#
# Velas: websocket de Hyperliquid (sin peso de API) + REST para el arranque y para reparar las últimas velas poco a poco.
import json, os, time, math, sys, random, threading, traceback, bisect
import urllib.request, urllib.error

MODE = os.environ.get("MODE", "paper").strip().lower()
# Live: qué variante copia (LIVE_VAR: B por omisión; E4 = B sin filtro BTC, Jose 29 dic 2026; E1 = B con el universo amplio, Jose 30 dic 2026 "adelante") y con qué
# etiqueta se deriva su cuenta (WALLET_LABEL: "agotamiento" por omisión = la cuenta de B; E4 usa "agotamiento-e4").
LIVE_VAR = os.environ.get("LIVE_VAR", "B").strip().upper()
WALLET_LABEL = os.environ.get("WALLET_LABEL", "agotamiento").strip()
# Salida escrita (regla de Jose 29 dic: entrar chico con salida): si la equity cae a metido × (1 − SALIDA_PCT), cierra todo y deja de
# abrir para siempre (queda en el estado de la cuenta: no se reabre al reiniciar mientras la equity siga debajo). 0 = sin salida.
SALIDA_PCT = float(os.environ.get("SALIDA_PCT", "0"))
# Cambio de variante en una cuenta que ya tenía dinero (Jose 31 dic 2026: la cuenta de E4 pasa a E1): el resultado, la salida y la
# copia cuentan desde DESDE_MS con BASE_USD como lo metido; lo anterior fue otra estrategia y no se mezcla. Van las dos o ninguna.
DESDE_MS = int(os.environ.get("DESDE_MS", "0"))
BASE_USD = float(os.environ.get("BASE_USD", "0"))
if (DESDE_MS > 0) != (BASE_USD > 0):
    raise SystemExit("DESDE_MS y BASE_USD van juntas")
if DESDE_MS and not 1.7e12 < DESDE_MS <= time.time() * 1000:
    raise SystemExit("DESDE_MS debe ser una hora pasada en milisegundos")
VERSION = "v3" if MODE == "paper" else ("live-1" if LIVE_VAR == "B" else f"live-1-{LIVE_VAR.lower()}")
U = "https://api.hyperliquid.xyz/info"
WS_URL = "wss://api.hyperliquid.xyz/ws"
CAPITAL = float(os.environ.get("CAPITAL", "1000"))
FEE = float(os.environ.get("FEE_SIDE", "0.00065"))
LEV = float(os.environ.get("LEV", "5"))
ONCE = os.environ.get("ONCE") == "1"
HL_PESO_MIN = float(os.environ.get("HL_PESO_MIN", "300"))
STEP = 300000
W = 20
BTC_LB = 288
STOPMAX = 0.06
MIND, MAXD = 36, 400
NEED = 36 + MAXD + 40
WAIT_MS = int(os.environ.get("WAIT_MS", "240000" if MODE == "paper" else "25000"))
TOP13 = ["STRK", "MON", "EIGEN", "FARTCOIN", "WLD", "ENA", "S", "CFX", "MNT", "LIT", "IMX", "ALGO", "TRUMP"]
REST = ["BTC", "ETH", "SOL", "BNB", "LTC", "DOGE", "SUI", "kPEPE", "CRV", "LINK", "XRP", "AAVE", "UNI", "ZRO",
        "ADA", "FET", "NEAR", "TAO", "HYPE", "PUMP", "XPL", "WLFI", "ZEC", "XMR"]
ALL = TOP13 + REST
UNIV = [c.strip() for c in os.environ.get("UNIVERSO", "").split(",") if c.strip()]
UNIV = list(dict.fromkeys(ALL + UNIV))  # universo amplio = las 37 + las de la lista (fija por variable: el replay no cambia)

B = dict(coins=ALL, L=36, vrat=0.5, clim=2.0, H=144, slots=2, btc=True, maxnew=1, trail=None)
if MODE == "live":
    _LIVE_DEFS = {"B": dict(B, desc="37 monedas, 2 lugares + filtro BTC + 1 por vela (réplica del paper)"),
                  "E4": dict(B, btc=False, desc="37 monedas, 2 lugares, sin filtro BTC (réplica de E4 del paper de eficiencia)"),
                  "E1": dict(B, coins=UNIV, desc=f"universo amplio ({len(UNIV)} monedas), 2 lugares, filtro BTC (réplica de E1 del paper de eficiencia)")}
    if LIVE_VAR not in _LIVE_DEFS:
        raise SystemExit(f"LIVE_VAR {LIVE_VAR} desconocida (opciones: {', '.join(_LIVE_DEFS)})")
    if LIVE_VAR == "E1" and (len(UNIV) <= len(ALL) or (WALLET_LABEL in ("agotamiento", "agotamiento-e4") and not DESDE_MS)):
        raise SystemExit("E1 necesita UNIVERSO (la misma lista del paper de eficiencia) y su propia WALLET_LABEL (agotamiento-e1), "
                         "o DESDE_MS y BASE_USD si hereda la cuenta de otra variante")
    VARS = {LIVE_VAR: _LIVE_DEFS[LIVE_VAR]}
    REF = {"B": 1.94, "E4": None, "E1": None}
else:
    VARS = {
        "B0": dict(B, desc="control: B igual (37 monedas, 2 lugares, filtro BTC)"),
        "E1": dict(B, coins=UNIV, desc=f"universo amplio ({len(UNIV)} monedas), 2 lugares, filtro BTC"),
        "E2": dict(B, coins=UNIV, slots=4, desc=f"universo amplio ({len(UNIV)} monedas), 4 lugares de 1.25x, filtro BTC"),
        "E3": dict(B, coins=UNIV, slots=3, desc=f"universo amplio ({len(UNIV)} monedas), 3 lugares de 1.67x, filtro BTC"),
        "E4": dict(B, btc=False, desc="37 monedas, 2 lugares, sin filtro BTC (mide cuánto aporta el filtro)"),
    }
    REF = {k: None for k in VARS}
COINS = sorted({c for v in VARS.values() for c in v["coins"]} | {"BTC"})


def log(*a):
    print(time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime()), *a, flush=True)


def mx(t):
    return time.strftime("%d-%m %H:%M", time.gmtime(t / 1000 - 6 * 3600)) + " MX"


# ---------- REST con limitador (v2.1) ----------
_hist, _lock = [], threading.Lock()
_pausa = [0.0]
N429 = {"n": 0}


def peso(b):
    if b.get("type") == "candleSnapshot":
        r = b["req"]
        n = max(1, min(5000, (r["endTime"] - r["startTime"]) // STEP))
        return 20 + math.ceil(n / 60)
    if b.get("type") in ("allMids", "clearinghouseState", "l2Book", "orderStatus", "spotClearinghouseState"):
        return 2
    return 20


def turno(w):
    while True:
        with _lock:
            t = time.time()
            if t >= _pausa[0]:
                while _hist and _hist[0][0] < t - 60:
                    _hist.pop(0)
                if sum(x[1] for x in _hist) + w <= HL_PESO_MIN:
                    _hist.append((t, w))
                    return
                wait = max(0.3, _hist[0][0] + 60 - t + 0.1)
            else:
                wait = _pausa[0] - t
        time.sleep(wait)


def post(b):
    w = peso(b)
    for i in range(10):
        turno(w)
        try:
            r = urllib.request.Request(U, data=json.dumps(b).encode(), headers={"Content-Type": "application/json"})
            return json.load(urllib.request.urlopen(r, timeout=30))
        except urllib.error.HTTPError as e:
            if e.code == 429:
                N429["n"] += 1
                espera = min(120, 10 * 2 ** i) + random.uniform(0, 5)
                _pausa[0] = time.time() + espera
                log(f"AVISO http 429 reintento {i+1}/10 pausa {espera:.0f}s")
                continue
            log("ERROR http", e.code, str(e)[:80])
            time.sleep(3 + 3 * i)
        except Exception as e:
            log("ERROR http", type(e).__name__, str(e)[:80])
            time.sleep(3 + 3 * i)
    raise RuntimeError("HL sin respuesta")


# ---------- velas: websocket + REST ----------
stores = {c: {} for c in COINS}
slock = threading.Lock()
WS = {"last": 0.0, "msgs": 0, "reconexiones": 0}


def put(c, x):
    with slock:
        stores[c][int(x["t"])] = [float(x["o"]), float(x["h"]), float(x["l"]), float(x["c"]), float(x["v"])]


def rest_fill(c, start, end):
    while start < end:
        cs = post({"type": "candleSnapshot", "req": {"coin": c, "interval": "5m", "startTime": start, "endTime": end}})
        if not cs:
            break
        for x in cs:
            put(c, x)
        nxt = max(int(x["t"]) for x in cs) + STEP
        if nxt <= start or len(cs) < 4900:
            break
        start = nxt


def ws_thread():
    import websocket
    while True:
        ws = None
        try:
            ws = websocket.create_connection(WS_URL, timeout=30)
            for c in COINS:
                ws.send(json.dumps({"method": "subscribe", "subscription": {"type": "candle", "coin": c, "interval": "5m"}}))
            WS["last"] = time.time()
            last_ping = time.time()
            ws.settimeout(10)
            while True:
                if time.time() - last_ping > 45:
                    ws.send(json.dumps({"method": "ping"}))
                    last_ping = time.time()
                try:
                    m = ws.recv()
                except websocket.WebSocketTimeoutException:
                    if time.time() - WS["last"] > 90:
                        raise RuntimeError("websocket sin mensajes 90 s")
                    continue
                if not m:
                    raise RuntimeError("websocket cerrado")
                j = json.loads(m)
                if j.get("channel") == "candle":
                    d = j["data"]
                    if d.get("s") in stores:
                        put(d["s"], d)
                        WS["last"] = time.time()
                        WS["msgs"] += 1
                elif j.get("channel") == "pong":
                    WS["last"] = time.time()
        except Exception as e:
            WS["reconexiones"] += 1
            log(f"WS reconectando ({type(e).__name__}: {str(e)[:60]})")
            time.sleep(5)
        finally:
            try:
                ws and ws.close()
            except Exception:
                pass


def repair_thread():
    """Repara poco a poco las últimas velas de cada moneda por REST (el websocket puede perder la última actualización)."""
    i = 0
    gap = float(os.environ.get("REPAIR_S", "12"))
    while True:
        time.sleep(gap)
        c = COINS[i % len(COINS)]
        i += 1
        try:
            now = int(time.time() * 1000)
            rest_fill(c, now - 4 * STEP, now)
        except Exception as e:
            log("ERROR reparar velas", c, str(e)[:80])


_SORT = {}


def series(c, now):
    st = stores[c]
    with slock:
        if c not in _SORT or _SORT[c][0] != len(st):
            _SORT[c] = (len(st), sorted(st))
        allt = _SORT[c][1]
        j = bisect.bisect_right(allt, now - STEP)
        ts = allt[max(0, j - (NEED + 40)):j]
        return ts, [list(st[t]) for t in ts]


# ---------- señales (igual al paper v2.1) ----------
def is_pivot(x, i, L, hi):
    if i - L < 0 or i + L >= len(x):
        return False
    w = x[i - L:i + L + 1]
    return x[i] == (max(w) if hi else min(w))


def signals_at(ts, bars, L):
    n = len(bars)
    out = []
    b = n - 1 - L
    if b < W + 1:
        return out
    h = [x[1] for x in bars]
    l = [x[2] for x in bars]
    dv = [x[4] * x[3] for x in bars]
    rg = [(bars[i][1] - bars[i][2]) / bars[i][3] for i in range(n)]
    mr = sum(rg[b - W:b]) / W
    rr = rg[b] / mr if mr > 0 else 0
    for hi, x in ((True, h), (False, l)):
        if not is_pivot(x, b, L, hi):
            continue
        a = None
        for j in range(b - 1, max(L - 1, b - MAXD - 1), -1):
            if is_pivot(x, j, L, hi):
                a = j
                break
        if a is None or not (MIND <= b - a <= MAXD):
            continue
        if hi and not x[b] > x[a]:
            continue
        if (not hi) and not x[b] < x[a]:
            continue
        if dv[a] <= 0:
            continue
        out.append(dict(side=-1 if hi else 1, piv=x[b], vr=dv[b] / dv[a], rr=rr, t_piv=ts[b], t_prev=ts[a]))
    return out


def new_state(inicio):
    return {"inicio_ms": inicio, "vars": {
        k: {"eq": CAPITAL, "peak": CAPITAL, "dd": 0.0, "pos": [], "ops": 0, "wins": 0, "stops": 0, "tiempo": 0,
            "trailing": 0, "senales": 0, "omitidas": 0, "filtradas_btc": 0, "fees": 0.0, "suma_neto_pct": 0.0,
            "liq": 0, "max_abiertas": 0, "uso_sum": 0.0, "con_pos": 0, "velas": 0,
            "post": {"g": 1.0, "ops": 0}}
        for k in VARS}}


EVENTS = []   # eventos de la réplica B (live): ("open"|"close", dict)
LIVE_T0 = [None]  # desde cuándo copia el live (ms): las operaciones de la réplica que entran antes no se copian


def process(S, T):
    inicio = S["inicio_ms"]
    price = {}
    for c in COINS:
        ts, bars = series(c, T)
        if len(bars) < NEED or ts[-1] != T - STEP:
            continue
        with slock:
            cur = list(stores[c][T]) if T in stores[c] else [bars[-1][3]] * 4 + [0.0]
        price[c] = (ts, bars, T, cur)
    btc_ret = None
    if "BTC" in price:
        bc = price["BTC"][1]
        if len(bc) > BTC_LB:
            btc_ret = bc[-1][3] / bc[-1 - BTC_LB][3] - 1
    for k, V in VARS.items():
        vs = S["vars"][k]
        keep = []
        for p in vs["pos"]:
            c = p["coin"]
            if c not in price:
                keep.append(p)
                continue
            ts, bars, _, _ = price[c]
            done = None
            for t, bar in zip(ts[-5:], bars[-5:]):
                if t < p["t_in"] or t <= p.get("t_chk", 0):
                    continue
                hh, ll, cc = bar[1], bar[2], bar[3]
                if p["side"] < 0 and hh >= p["stop"]:
                    done = (p["stop"], "trailing" if p.get("trail_on") else "stop", t)
                    break
                if p["side"] > 0 and ll <= p["stop"]:
                    done = (p["stop"], "trailing" if p.get("trail_on") else "stop", t)
                    break
                p["t_chk"] = t
                if V["trail"]:
                    dist, act = V["trail"]
                    fav = (hh - p["e"]) / p["e"] if p["side"] > 0 else (p["e"] - ll) / p["e"]
                    p["mfe"] = max(p.get("mfe", 0.0), fav)
                    if p["mfe"] >= act:
                        ext = p["e"] * (1 + p["side"] * p["mfe"])
                        ns = ext * (1 - p["side"] * dist)
                        if (p["side"] > 0 and ns > p["stop"]) or (p["side"] < 0 and ns < p["stop"]):
                            p["stop"] = ns
                            p["trail_on"] = True
                if t >= p["t_in"] + (V["H"] - 1) * STEP:
                    done = (cc, "tiempo", t)
                    break
            if done:
                px, why, t = done
                r = p["side"] * (px - p["e"]) / p["e"] - 2 * FEE
                pnl = p["notional"] * r
                eq0 = vs["eq"]
                vs["eq"] += pnl
                vs["ops"] += 1
                vs["wins"] += pnl > 0
                vs[{"stop": "stops", "tiempo": "tiempo", "trailing": "trailing"}[why]] += 1
                vs["fees"] += p["notional"] * 2 * FEE
                vs["suma_neto_pct"] += r * 100
                vs["peak"] = max(vs["peak"], vs["eq"])
                vs["dd"] = min(vs["dd"], vs["eq"] / vs["peak"] - 1)
                if LIVE_T0[0] and p["t_in"] >= LIVE_T0[0]:
                    vs["post"]["g"] *= 1 + pnl / eq0
                    vs["post"]["ops"] += 1
                log(f"AGOT-{k} CIERRE {c} {'CORTO' if p['side']<0 else 'LARGO'} {why} vela {mx(t)} entrada {p['e']:.6g} salida {px:.6g} "
                    f"neto {r*100:+.2f}% pnl ${pnl:+.2f} equity ${vs['eq']:.2f}")
                if MODE == "live" and k == LIVE_VAR:
                    EVENTS.append(("close", dict(coin=c, side=p["side"], why=why, px=px, t=t, T=T, r=r, t_in=p["t_in"], e=p["e"])))
                if vs["eq"] <= CAPITAL * 0.1:
                    vs["liq"] += 1
                    log(f"AGOT-{k} LIQ equity ${vs['eq']:.2f}")
            else:
                keep.append(p)
        vs["pos"] = keep
        new = 0
        for c in V["coins"]:
            if c not in price:
                continue
            ts, bars, t_cur, cur = price[c]
            if ts[-1] < inicio:
                continue
            for s in signals_at(ts, bars, V["L"]):
                if s["vr"] > V["vrat"] or s["rr"] < V["clim"]:
                    continue
                vs["senales"] += 1
                e = cur[0]
                stop = s["piv"] * (1 + 0.001 * (1 if s["side"] < 0 else -1))
                risk = abs(e - stop) / e
                tag = f"AGOT-{k} SENAL {c} {'CORTO' if s['side']<0 else 'LARGO'} pivote {mx(s['t_piv'])} vol {s['vr']:.2f}x rango {s['rr']:.1f}x stop {risk*100:.2f}%"
                if (s["side"] < 0 and e >= stop) or (s["side"] > 0 and e <= stop) or risk > STOPMAX:
                    vs["omitidas"] += 1
                    log(tag, "OMITIDA stop>6% o ya pasado")
                    continue
                if V["btc"]:
                    if btc_ret is None or (s["side"] > 0 and btc_ret < 0) or (s["side"] < 0 and btc_ret > 0):
                        vs["filtradas_btc"] += 1
                        log(tag, f"FILTRADA BTC 24h {'?' if btc_ret is None else f'{btc_ret*100:+.2f}%'}")
                        continue
                if len(vs["pos"]) >= V["slots"] or any(p["coin"] == c for p in vs["pos"]):
                    vs["omitidas"] += 1
                    log(tag, "OMITIDA lugares llenos")
                    continue
                if new >= V["maxnew"]:
                    vs["omitidas"] += 1
                    log(tag, "OMITIDA ya hubo entrada en esta vela")
                    continue
                notional = vs["eq"] * LEV / V["slots"]
                vs["pos"].append(dict(coin=c, side=s["side"], e=e, stop=stop, t_in=t_cur, notional=notional, mfe=0.0))
                new += 1
                vs["max_abiertas"] = max(vs["max_abiertas"], len(vs["pos"]))
                log(tag, f"ENTRADA {e:.6g} vela {mx(t_cur)} nocional ${notional:.2f}" + ("" if T in stores[c] else " (sin vela aún: último cierre)"))
                if MODE == "live" and k == LIVE_VAR:
                    EVENTS.append(("open", dict(coin=c, side=s["side"], e=e, stop=stop, t_in=t_cur, T=T, frac=LEV / V["slots"])))
        # eficiencia de capital: nocional abierto ÷ equity cerrada, por vela
        if T >= inicio:
            vs["velas"] += 1
            if vs["pos"]:
                vs["con_pos"] += 1
                vs["uso_sum"] += sum(p["notional"] for p in vs["pos"]) / max(vs["eq"], 1e-9)


def last_close(c):
    st = stores.get(c) or {}
    with slock:
        return st[max(st)][3] if st else None


def resumen_paper(S, now):
    inicio = S["inicio_ms"]
    dias = max((now - inicio) / 86400000, 1e-9)
    out = {"version": VERSION, "ahora": now, "inicio_ms": inicio, "dias": round(dias, 3), "http_429_ultima_hora": N429["n"],
           "ws_mensajes": WS["msgs"], "ws_reconexiones": WS["reconexiones"], "universo_amplio_n": len(UNIV)}
    N429["n"] = 0
    for k, vs in S["vars"].items():
        unreal = 0.0
        pos = []
        for p in vs["pos"]:
            last = last_close(p["coin"])
            u = p["notional"] * p["side"] * (last - p["e"]) / p["e"] if last else 0.0
            unreal += u
            pos.append({"coin": p["coin"], "lado": "corto" if p["side"] < 0 else "largo", "entrada": p["e"],
                        "desde": mx(p["t_in"]), "pnl_usd": round(u, 2)})
        g = vs["eq"] / CAPITAL
        nv = max(vs["velas"], 1)
        out[k] = {"desc": VARS[k]["desc"], "equity_cerrado": round(vs["eq"], 2), "no_realizado": round(unreal, 2),
                  "pnl_usd": round(vs["eq"] - CAPITAL, 2), "pct_total": round((g - 1) * 100, 2),
                  "pct_dia": round(((g ** (1 / dias)) - 1) * 100, 3) if g > 0 else -100,
                  "ref_pct_dia_backtest": REF[k], "senales": vs["senales"], "senales_dia": round(vs["senales"] / dias, 2),
                  "filtradas_btc": vs["filtradas_btc"],
                  "operaciones": vs["ops"], "aciertos_pct": round(100 * vs["wins"] / vs["ops"], 1) if vs["ops"] else None,
                  "prom_neto_pct_op": round(vs["suma_neto_pct"] / vs["ops"], 3) if vs["ops"] else None,
                  "stops": vs["stops"], "por_tiempo": vs["tiempo"], "por_trailing": vs["trailing"], "omitidas": vs["omitidas"],
                  "peor_caida_pct": round(vs["dd"] * 100, 2), "comisiones": round(vs["fees"], 2),
                  "abiertas": pos, "max_abiertas": vs["max_abiertas"], "liq": vs["liq"],
                  "uso_prom_x": round(vs["uso_sum"] / nv, 3), "uso_pct_del_tope": round(vs["uso_sum"] / nv / LEV * 100, 1),
                  "tiempo_con_posicion_pct": round(vs["con_pos"] / nv * 100, 1)}
    return out


# ================================== LIVE ==================================
LV = {}


def live_setup():
    from eth_account import Account
    from eth_utils import keccak
    from hyperliquid.info import Info
    from hyperliquid.utils import constants
    pk = os.environ.get("PRIVATE_KEY", "").strip()
    if not pk:
        raise SystemExit("falta PRIVATE_KEY")
    kb = bytes.fromhex(pk[2:] if pk.startswith("0x") else pk)
    acct = Account.from_key(keccak(kb + WALLET_LABEL.encode()))
    LV.update(acct=acct, me=acct.address, ex=None, lots={}, lev_ok=set(), errores=0, omitidas=0, trades=[],
              info=Info(constants.MAINNET_API_URL, skip_ws=True), consts=constants, ledger=None, ledger_t=0,
              entries=os.environ.get("LIVE_ENTRIES", "1") == "1", close_all=os.environ.get("CLOSE_ALL", "0") == "1",
              min_eq=float(os.environ.get("MIN_EQUITY_USD", "20")), cat=float(os.environ.get("STOP_EMERGENCIA_PCT", "0.02")))
    meta = post({"type": "meta"})
    LV["szd"] = {u["name"]: u["szDecimals"] for u in meta["universe"]}
    LV["maxlev"] = {u["name"]: u["maxLeverage"] for u in meta["universe"]}


def ex():
    if LV["ex"] is None:
        from hyperliquid.exchange import Exchange
        LV["ex"] = Exchange(LV["acct"], LV["consts"].MAINNET_API_URL, account_address=LV["me"])
    return LV["ex"]


def account():
    me = LV["me"]
    cs = post({"type": "clearinghouseState", "user": me})
    spot = post({"type": "spotClearinghouseState", "user": me})
    usdc = next((b for b in spot.get("balances", []) if b["coin"] == "USDC"), None)
    try:
        mode = post({"type": "userAbstraction", "user": me})
    except Exception:
        mode = None
    perp_val = float(cs["marginSummary"]["accountValue"])
    used = float(cs["marginSummary"]["totalMarginUsed"])
    if mode in ("unifiedAccount", "portfolioMargin") and usdc:
        eq = float(usdc["total"])
    else:
        eq = perp_val + (float(usdc["total"]) - float(usdc["hold"]) if usdc else 0.0)
    pos = {p["position"]["coin"]: p["position"] for p in cs["assetPositions"] if float(p["position"]["szi"])}
    upnl = sum(float(p["unrealizedPnl"]) for p in pos.values())
    return {"equity": eq, "used": used, "free": eq - used, "pos": pos, "upnl": upnl, "mode": mode}


def ledger_movs():
    """Dinero que entra/sale de la cuenta (como live-bb5): deposit, withdraw, send, spotTransfer, internal/subAccountTransfer."""
    if LV["ledger"] is not None and time.time() - LV["ledger_t"] < 600:
        return LV["ledger"]
    me = LV["me"].lower()
    out, start = [], 0
    while True:
        r = post({"type": "userNonFundingLedgerUpdates", "user": LV["me"], "startTime": start})
        if not r:
            break
        for u in r:
            d = u.get("delta", {})
            ty = d.get("type")
            src, dst = (d.get("user") or "").lower(), (d.get("destination") or "").lower()
            fee = float(d.get("fee") or 0)
            usd = None
            if ty == "deposit":
                usd = float(d.get("usdc", 0))
            elif ty == "withdraw":
                usd = -(float(d.get("usdc", 0)) + fee)
            elif ty in ("send", "spotTransfer", "internalTransfer", "subAccountTransfer"):
                if ty == "send":
                    amt = float(d["amount"]) if d.get("token") == "USDC" else float(d.get("usdcValue") or 0)
                elif ty == "spotTransfer":
                    amt = float(d.get("usdcValue") or 0)
                else:
                    amt = float(d.get("usdc", 0))
                if src != dst:
                    usd = amt if dst == me else (-(amt + fee) if src == me else None)
            if usd:
                out.append({"t": int(u["time"]), "usd": round(usd, 6), "tipo": ty})
        if len(r) < 500:
            break
        start = max(int(u["time"]) for u in r) + 1
    if DESDE_MS:
        out = [{"t": DESDE_MS, "usd": BASE_USD, "tipo": "base"}] + [m for m in out if m["t"] > DESDE_MS]
    LV["ledger"], LV["ledger_t"] = out, time.time()
    return out


def round_sz(sz, c):
    q = 10 ** LV["szd"][c]
    return math.floor(sz * q + 1e-9) / q


def round_px(px, c):
    px = float(f"{px:.5g}")
    return round(px, max(0, 6 - LV["szd"][c]))


def filled(resp):
    try:
        s = resp["response"]["data"]["statuses"][0]
    except Exception:
        raise RuntimeError(f"respuesta rara {json.dumps(resp)[:200]}")
    if "filled" in s:
        return float(s["filled"]["totalSz"]), float(s["filled"]["avgPx"]), s["filled"]["oid"]
    if "resting" in s:
        return 0.0, None, s["resting"]["oid"]
    raise RuntimeError(f"orden rechazada {json.dumps(s)[:200]}")


def place_cat(lot):
    """Stop de emergencia en Hyperliquid, STOP_EMERGENCIA_PCT más allá del stop del paper (el bot cierra antes, al stop)."""
    c, side = lot["coin"], lot["side"]
    trig = round_px(lot["stop"] * (1 - side * LV["cat"]), c)
    lim = round_px(trig * (1 - side * 0.05), c)  # precio peor aceptado al dispararse (orden a mercado)
    try:
        r = ex().order(c, side < 0, lot["sz"], lim, {"trigger": {"triggerPx": trig, "isMarket": True, "tpsl": "sl"}}, reduce_only=True)
        _, _, oid = filled(r)
        lot["cat_oid"], lot["cat_px"] = oid, trig
    except Exception as e:
        LV["errores"] += 1
        log(f"AGOT-LIVE ERROR stop de emergencia {c}: {e}")


def live_open(ev, acc):
    c, side = ev["coin"], ev["side"]
    tag = f"AGOT-LIVE {c} {'CORTO' if side<0 else 'LARGO'} vela {mx(ev['t_in'])}"
    why = None
    if LV["close_all"] or not LV["entries"]:
        why = "entradas apagadas"
    elif acc["equity"] < LV["min_eq"]:
        why = f"cuenta ${acc['equity']:.2f} < ${LV['min_eq']:.0f}"
    elif c in acc["pos"] or c in LV["lots"]:
        why = "ya hay posición en esa moneda"
    elif c not in LV["szd"]:
        why = "moneda sin datos"
    if why:
        LV["omitidas"] += 1
        log(tag, "OMITIDA", why)
        return
    E = ex()
    lev = int(min(10, LV["maxlev"][c]))
    if c not in LV["lev_ok"]:
        r = E.update_leverage(lev, c, True)
        if r.get("status") != "ok":
            raise RuntimeError(f"apalancamiento {c}: {r}")
        LV["lev_ok"].add(c)
    closed_eq = acc["equity"] - acc["upnl"]
    want = closed_eq * ev["frac"]
    cap = acc["free"] * 0.97 * lev
    ntl = min(want, cap)
    if ntl < want - 0.01:
        log(tag, f"AJUSTE margen: nocional ${want:.2f} → ${ntl:.2f} (libre ${acc['free']:.2f} a {lev}x)")
    mid = float(post({"type": "allMids"})[c])
    sz = round_sz(ntl / mid, c)
    if sz * mid < 11:
        LV["omitidas"] += 1
        log(tag, f"OMITIDA nocional ${sz*mid:.2f} < $11")
        return
    fsz, px, _ = filled(E.market_open(c, side > 0, sz, None, 0.01))
    if fsz <= 0:
        raise RuntimeError(f"entrada {c} sin ejecutar")
    lot = dict(coin=c, side=side, sz=fsz, px=px, stop=ev["stop"], e_paper=ev["e"], t_in=ev["t_in"], t_open=int(time.time() * 1000),
               ntl=fsz * px, eq_antes=closed_eq, cat_oid=None)
    LV["lots"][c] = lot
    place_cat(lot)
    dif = side * (ev["e"] - px) / ev["e"] * 100
    log(tag, f"ENTRADA LIVE @ {px} sz {fsz} (${fsz*px:.2f} = {fsz*px/closed_eq:.2f}x de ${closed_eq:.2f}) · paper @ {ev['e']:.6g} "
        f"(diferencia {dif:+.3f} %) · stop {ev['stop']:.6g} · emergencia {lot.get('cat_px')} · {lev}x cruzado")


def live_close(c, motivo, paper=None):
    lot = LV["lots"].get(c)
    E = ex()
    if lot and lot.get("cat_oid"):
        try:
            E.cancel(c, lot["cat_oid"])
        except Exception:
            pass
    acc = account()
    p = acc["pos"].get(c)
    px = None
    if p:
        szi = abs(float(p["szi"]))
        sz, px, _ = filled(E.market_close(c, szi, None, 0.02))
        if sz + 1e-12 < szi:
            log(f"AGOT-LIVE ERROR cierre parcial {c}: {sz} de {szi}")
    if not lot:
        log(f"AGOT-LIVE CIERRE {c} {motivo} (posición sin lote del bot) @ {px}")
        return
    if px is None:
        px = lot.get("cat_px") or lot["stop"]  # ya no estaba: lo cerró el stop de emergencia
        motivo += " (ya cerrada en Hyperliquid)"
    r_live = lot["side"] * (px - lot["px"]) / lot["px"] - 2 * 0.00045
    pnl = lot["ntl"] * r_live
    tr = dict(lot, salida=px, t_out=int(time.time() * 1000), motivo=motivo, neto_pct=round(r_live * 100, 3), pnl_usd=round(pnl, 4))
    txt = ""
    if paper:
        tr["paper_neto_pct"] = round(paper["r"] * 100, 3)
        tr["paper_salida"] = paper["px"]
        txt = f" · paper {paper['why']} @ {paper['px']:.6g} neto {paper['r']*100:+.3f} % (diferencia {(r_live - paper['r'])*100:+.3f} pts)"
    LV["trades"].append(tr)
    LV["lots"].pop(c, None)
    log(f"AGOT-LIVE CIERRE {c} {'CORTO' if lot['side']<0 else 'LARGO'} {motivo} @ {px} entrada {lot['px']} neto {r_live*100:+.3f} % "
        f"(comisión 0.045 % por lado) pnl ${pnl:+.2f}{txt} TRADE {json.dumps(tr)}")


def live_watch_stops():
    """Stop al precio del paper: si el precio medio lo cruza, cierra a mercado (el paper lo da por hecho a ese precio)."""
    if not LV["lots"]:
        return
    mids = post({"type": "allMids"})
    for c, lot in list(LV["lots"].items()):
        m = float(mids.get(c, 0) or 0)
        if not m:
            continue
        if (lot["side"] > 0 and m <= lot["stop"]) or (lot["side"] < 0 and m >= lot["stop"]):
            try:
                live_close(c, f"stop (precio {m:.6g} cruzó {lot['stop']:.6g})")
                LV.setdefault("stop_live", {})[c] = lot["t_in"]
            except Exception as e:
                LV["errores"] += 1
                log(f"AGOT-LIVE ERROR stop {c}: {e}")


def live_handle(ev_kind, ev):
    c = ev["coin"]
    if ev_kind == "open":
        if ev["t_in"] < (LIVE_T0[0] or 1e30):
            return
        acc = account()
        try:
            live_open(ev, acc)
        except Exception as e:
            LV["errores"] += 1
            log(f"AGOT-LIVE ERROR entrada {c}: {e}")
    else:
        if ev["t_in"] < (LIVE_T0[0] or 1e30):
            return
        if c in LV["lots"] and LV["lots"][c]["t_in"] == ev["t_in"]:
            try:
                live_close(c, ev["why"], paper=ev)
            except Exception as e:
                LV["errores"] += 1
                log(f"AGOT-LIVE ERROR cierre {c}: {e}")
        else:
            prev = [t for t in LV["trades"] if t["coin"] == c and t["t_in"] == ev["t_in"]]
            if prev:
                t = prev[-1]
                t["paper_neto_pct"], t["paper_salida"] = round(ev["r"] * 100, 3), ev["px"]
                log(f"AGOT-LIVE COMPARA {c}: live cerró antes ({t['motivo']}, neto {t['neto_pct']:+.3f} %) · paper {ev['why']} "
                    f"@ {ev['px']:.6g} neto {ev['r']*100:+.3f} % (diferencia {t['neto_pct'] - ev['r']*100:+.3f} pts)")


def live_reconcile(S, acc):
    """Al arrancar: adopta las posiciones de Hyperliquid que la réplica tiene abiertas; cierra las que la réplica ya cerró."""
    vs = S["vars"][LIVE_VAR]
    open_p = {p["coin"]: p for p in vs["pos"] if LIVE_T0[0] and p["t_in"] >= LIVE_T0[0]}
    for c, hp in acc["pos"].items():
        side = 1 if float(hp["szi"]) > 0 else -1
        p = open_p.get(c)
        if p and p["side"] == side:
            LV["lots"][c] = dict(coin=c, side=side, sz=abs(float(hp["szi"])), px=float(hp["entryPx"]), stop=p["stop"], e_paper=p["e"],
                                 t_in=p["t_in"], t_open=None, ntl=abs(float(hp["positionValue"])), eq_antes=None, cat_oid=None)
            log(f"AGOT-LIVE RECUPERADA {c} {'CORTO' if side<0 else 'LARGO'} sz {hp['szi']} @ {hp['entryPx']} (réplica desde {mx(p['t_in'])})")
        else:
            log(f"AGOT-LIVE DESCUADRE {c}: posición en Hyperliquid que la réplica no tiene abierta → se cierra")
            try:
                live_close(c, "descuadre al arrancar")
            except Exception as e:
                LV["errores"] += 1
                log(f"AGOT-LIVE ERROR cierre {c}: {e}")
    # órdenes viejas (stops de emergencia de antes del reinicio): se borran y se ponen de nuevo
    try:
        for o in post({"type": "frontendOpenOrders", "user": LV["me"]}):
            try:
                ex().cancel(o["coin"], o["oid"])
            except Exception:
                pass
    except Exception as e:
        log(f"AGOT-LIVE ERROR órdenes abiertas: {e}")
    for lot in LV["lots"].values():
        place_cat(lot)
    for c, p in open_p.items():
        if c not in LV["lots"]:
            log(f"AGOT-LIVE AVISO la réplica tiene {c} abierta desde {mx(p['t_in'])} pero Hyperliquid no: no se entra tarde")


def fills_since(t0):
    out, start = [], t0
    while True:
        r = post({"type": "userFillsByTime", "user": LV["me"], "startTime": int(start), "aggregateByTime": True})
        if not r:
            break
        out += r
        if len(r) < 2000:
            break
        start = r[-1]["time"] + 1
    return out


def resumen_live(S, acc, now):
    movs = ledger_movs()
    metido = sum(m["usd"] for m in movs)
    t0 = LIVE_T0[0]
    dias = (now - t0) / 86400000 if t0 else 0
    fees = closed = funding = 0.0
    nclose = 0
    if t0:
        try:
            fl = fills_since(t0)
            fees = sum(float(f["fee"]) for f in fl)
            closed = sum(float(f["closedPnl"]) for f in fl)
            nclose = sum(1 for f in fl if f.get("dir", "").startswith("Close"))
            fu, start = [], t0
            while True:
                r = post({"type": "userFunding", "user": LV["me"], "startTime": int(start)})
                fu += r
                if len(r) < 500:
                    break
                start = r[-1]["time"] + 1
            funding = sum(float(x["delta"]["usdc"]) for x in fu)
        except Exception as e:
            log(f"AGOT-LIVE ERROR fills: {e}")
    gan = acc["equity"] - metido if metido else None
    vs = S["vars"][LIVE_VAR]
    pg = vs["post"]["g"]
    unreal_p = 0.0
    for p in vs["pos"]:
        if t0 and p["t_in"] >= t0:
            last = last_close(p["coin"])
            if last:
                unreal_p += p["notional"] * p["side"] * (last - p["e"]) / p["e"] / vs["eq"]
    tr = LV["trades"]
    out = {"estrategia": f"LIVE Agotamiento 5x · variante {LIVE_VAR} ({VARS[LIVE_VAR]['desc']}) · copia de la réplica del paper",
           "version": VERSION, "cuenta": LV["me"], "ahora": now, "desde_mx": mx(t0) if t0 else None, "dias": round(dias, 3),
           "metido_usd": round(metido, 4), "equity_usd": round(acc["equity"], 4), "ganancia_usd": round(gan, 4) if gan is not None else None,
           "ganancia_pct": round(gan / metido * 100, 3) if gan is not None and metido else None,
           "pct_dia": round(((acc["equity"] / metido) ** (1 / dias) - 1) * 100, 3) if metido and dias > 0.04 and acc["equity"] > 0 else None,
           "no_realizado_usd": round(acc["upnl"], 4), "pnl_cerrado_hl_usd": round(closed, 4), "comisiones_usd": round(fees, 4),
           "funding_usd": round(funding, 4), "cierres_hl": nclose,
           "operaciones_bot": len(tr), "aciertos_pct": round(100 * sum(t["pnl_usd"] > 0 for t in tr) / len(tr), 1) if tr else None,
           "abiertas": [{k: l[k] for k in ("coin", "side", "sz", "px", "stop", "t_in")} | {"desde": mx(l["t_in"])} for l in LV["lots"].values()],
           "omitidas": LV["omitidas"], "errores": LV["errores"], "margen_usado_usd": round(acc["used"], 4),
           "paper_mismo_periodo_pct": round((pg - 1) * 100, 3) if t0 else None,
           "paper_mismo_periodo_con_abierto_pct": round((pg * (1 + unreal_p) - 1) * 100, 3) if t0 else None,
           "paper_mismo_periodo_operaciones": vs["post"]["ops"],
           ("paper_B_desde_21dic" if LIVE_VAR == "B" else f"paper_{LIVE_VAR}_desde_inicio"): {"equity_cerrado": round(vs["eq"], 2), "pnl_usd": round(vs["eq"] - CAPITAL, 2), "operaciones": vs["ops"]},
           "comparacion_por_operacion": [{k: t.get(k) for k in ("coin", "side", "t_in", "px", "e_paper", "salida", "paper_salida",
                                                                 "neto_pct", "paper_neto_pct", "motivo")} for t in tr[-20:]],
           "entradas_activas": LV["entries"] and not LV["close_all"] and not LV.get("salida"), "ws_reconexiones": WS["reconexiones"],
           "salida_pct": SALIDA_PCT or None, "salida_equity_usd": round(metido * (1 - SALIDA_PCT), 2) if SALIDA_PCT and metido else None,
           "salida_activada": bool(LV.get("salida")),
           "http_429_ultima_hora": N429["n"]}
    N429["n"] = 0
    return out


# ================================== MAIN ==================================
def main():
    inicio = int(os.environ.get("INICIO_MS", "0")) or (int(time.time() * 1000) // STEP) * STEP
    S = new_state(inicio)
    if MODE == "live":
        live_setup()
    log("AGOT ARRANQUE", json.dumps({"modo": MODE, "version": VERSION, "inicio_ms": inicio, "inicio_mx": mx(inicio), "capital_por_variante": CAPITAL,
                                     "lev": LEV, "costo_lado": FEE, "monedas": len(COINS), "universo_amplio": len(UNIV),
                                     "cuenta": LV.get("me"), "variantes": {k: v["desc"] for k, v in VARS.items()}}))
    threading.Thread(target=ws_thread, daemon=True).start()
    now = int(time.time() * 1000)
    for c in COINS:  # historia completa por REST
        try:
            rest_fill(c, inicio - (NEED + 5) * STEP, now)
        except Exception as e:
            log("ERROR velas", c, str(e)[:80])
    log(f"AGOT velas cargadas ({len(COINS)} monedas)")
    if MODE == "live":
        movs = ledger_movs()
        dep = [m for m in movs if m["usd"] > 0]
        if dep:
            LIVE_T0[0] = dep[0]["t"]
    T_done = inicio - STEP
    now = int(time.time() * 1000)
    Tnow = (now // STEP) * STEP
    T = T_done + STEP
    while T <= Tnow - STEP:  # reconstruye todo lo cerrado; la vela actual se procesa en el ciclo
        process(S, T)
        T_done = T
        T += STEP
    EVENTS.clear()
    log("AGOT RECONSTRUIDO hasta", mx(T_done))
    threading.Thread(target=repair_thread, daemon=True).start()
    acc = None
    if MODE == "live":
        acc = account()
        log(f"AGOT-LIVE cuenta {LV['me']} · valor ${acc['equity']:.2f} · " + (f"copia desde {mx(LIVE_T0[0])}" if LIVE_T0[0] else "ESPERANDO FONDOS (sin fondos no opera)"))
        if LIVE_T0[0]:
            live_reconcile(S, acc)
    last_res, last_wait = 0, time.time()
    while True:
        now = int(time.time() * 1000)
        Tnow = (now // STEP) * STEP
        if Tnow > T_done:
            missing = [c for c in COINS if Tnow not in stores[c]]
            need_prev = [c for c in COINS if (Tnow - STEP) not in stores[c]]
            if need_prev and now - Tnow > 8000:
                for c in need_prev[:10]:
                    try:
                        rest_fill(c, Tnow - 3 * STEP, now)
                    except Exception as e:
                        log("ERROR velas", c, str(e)[:80])
            if not missing or now - Tnow >= WAIT_MS:
                if T_done < Tnow - STEP:
                    log("AGOT AVISO se procesaron varias velas de golpe (retraso)")
                T = T_done + STEP
                while T <= Tnow:
                    process(S, T)
                    T_done = T
                    T += STEP
        if MODE == "live":
            try:
                if not LIVE_T0[0] and time.time() - last_wait > 60:
                    last_wait = time.time()
                    LV["ledger_t"] = 0
                    dep = [m for m in ledger_movs() if m["usd"] > 0]
                    if dep:
                        LIVE_T0[0] = dep[0]["t"]
                        log(f"AGOT-LIVE FONDEADA {LV['me']} con ${dep[0]['usd']:.2f} · copia la réplica desde {mx(LIVE_T0[0])}")
                while EVENTS:
                    kind, ev = EVENTS.pop(0)
                    if now - ev["T"] > 2 * STEP:
                        log(f"AGOT-LIVE AVISO evento viejo ({kind} {ev['coin']} vela {mx(ev['T'])}): no se copia")
                        continue
                    live_handle(kind, ev)
                if SALIDA_PCT > 0 and LIVE_T0[0] and not LV.get("salida") and time.time() - LV.get("salida_t", 0) > 60:
                    LV["salida_t"] = time.time()
                    metido = sum(m["usd"] for m in ledger_movs())
                    eq = account()["equity"]
                    if metido > 0 and eq <= metido * (1 - SALIDA_PCT):
                        LV.update(salida=True, entries=False, close_all=True)
                        log(f"AGOT-LIVE SALIDA equity ${eq:.2f} ≤ ${metido * (1 - SALIDA_PCT):.2f} (metido ${metido:.2f} − {SALIDA_PCT*100:.0f} %): "
                            f"cierra todo y no abre más")
                if LV["close_all"]:
                    for c in list(LV["lots"]):
                        live_close(c, "manual (CLOSE_ALL)")
                live_watch_stops()
            except Exception as e:
                LV["errores"] += 1
                log(f"AGOT-LIVE ERROR ciclo: {e} {traceback.format_exc()[-300:]}")
        if now - last_res >= 3600000 or ONCE:
            last_res = now
            try:
                if MODE == "live":
                    acc = account()
                    log("AGOT-LIVE RESUMEN", json.dumps(resumen_live(S, acc, now), ensure_ascii=False))
                    log("AGOT RESUMEN", json.dumps(resumen_paper(S, now)))
                else:
                    log("AGOT RESUMEN", json.dumps(resumen_paper(S, now)))
            except Exception as e:
                log(f"ERROR resumen: {e} {traceback.format_exc()[-300:]}")
        if ONCE:
            return
        time.sleep(3 if MODE == "live" else 10)


if __name__ == "__main__":
    while True:
        try:
            main()
            if ONCE:
                break
        except SystemExit:
            raise
        except Exception:
            log("AGOT ERROR", traceback.format_exc()[-400:])
            time.sleep(30)
