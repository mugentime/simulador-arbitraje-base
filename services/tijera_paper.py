"""Paper trading de variantes de TIJERA (antes "Todas"), solo precios públicos de Hyperliquid. Sin llaves, sin órdenes.
MODE=compresion: universo >=3x con piso de liquidez y σ; entra en una moneda (long+short) cuando el ancho de sus
  bandas de Bollinger (20 velas de 1 h) está en su percentil <= 20 % de los últimos 7 días. Una operación por moneda a
  la vez; trailing 3 % por pierna solo en ganancia; sin stop; cierre a 96 h desde la entrada.
MODE=piramide: regla de paper-todas (tanda diaria 14:00 UTC, top 30 % más volátil del universo >=5x, long+short,
  trailing 3 %, se reabre si cierran las dos piernas, cierre a 96 h de la tanda) + añadidos a la pierna que va ganando
  en cada nuevo cruce a favor de la banda media (cierre de 1 h), 50/25/12.5 % del tamaño original, máximo 3, solo si va
  en ganancia; el trailing protege la posición completa (precio promedio). Ninguna cartera pasa de 5x.
MODE=noreabre (Jose 28 dic, doc 141): la regla de paper-todas pero sin reabrir (solo entra la tanda diaria), con margen de
  emergencia (si una cartera baja de MARGEN_EMERGENCIA_X veces su mantenimiento, se igualan las razones margen/mantenimiento,
  como live-todas desde ab45797). En el mismo RESUMEN va "regla_actual": la misma réplica reabriendo, para comparar.
  VARIANTES (Jose 30 dic, doc 145): JSON {nombre: {"trail": 0.04, "hedge": 0.5}} con variantes de "nunca reabrir" que se
  simulan con las mismas velas y salen en "variantes" del RESUMEN. trail = ancho del trailing; hedge = fracción del neto
  (nocional de largos − cortos) que se cubre con BTC, reajustada al cierre de cada hora si se aleja HEDGE_BAND de la equity.
Dos carteras virtuales (longs / shorts), $CAPITAL/2 cada una, margen cruzado. Al cerrar una operación se igualan.
Se reconstruye todo desde INICIO_MS en cada ciclo (velas de 15 min), así un reinicio no pierde nada.
Logs: ARRANQUE, UNIVERSO, ENTRADA, ANADIDO, CIERRE, LIQ, RESUMEN (cada hora), ERROR. Prefijo PFX.
"""
import json, os, time, math, urllib.request, statistics, sys

MODE = os.environ.get("MODE", "compresion")
PFX = os.environ.get("PFX", {"compresion": "TIJERA-C", "noreabre": "TIJERA-NR"}.get(MODE, "TIJERA-P"))
CAPITAL = float(os.environ.get("CAPITAL", "1000"))
INICIO_MS = int(os.environ.get("INICIO_MS", str(int(time.time() // 3600 * 3600 * 1000))))
FEE = float(os.environ.get("FEE_SIDE", "0.0005"))
TRAIL = float(os.environ.get("TRAIL", "0.03"))
HOLD_H = float(os.environ.get("HOLD_H", "96"))
LEG = float(os.environ.get("LEG_USD", "20" if MODE == "compresion" else "23"))
MAXOPS = int(os.environ.get("MAXOPS", "100"))
BB_PCT = float(os.environ.get("BB_PCT", "0.20"))
SIG_MIN = float(os.environ.get("SIGMA_DIA_MIN", "0.03"))
VOL_MIN = float(os.environ.get("VOL_MIN", "1500000" if MODE == "compresion" else "0"))
OI_MIN = float(os.environ.get("OI_MIN", "1000000" if MODE == "compresion" else "0"))
LEV_MIN = int(os.environ.get("LEV_MIN", "3" if MODE == "compresion" else "5"))
TOP_FRAC = float(os.environ.get("TOP_FRAC", "0.30"))
ENTRY_H = int(os.environ.get("ENTRY_HOUR_UTC", "14"))
ADDS = [] if (os.environ.get("NO_ADDS") == "1" or MODE == "noreabre") else [0.5, 0.25, 0.125]
REABRIR = os.environ.get("REABRIR", "0" if MODE == "noreabre" else "1") == "1"
EMERG_X = float(os.environ.get("MARGEN_EMERGENCIA_X", "2.5" if MODE == "noreabre" else "0"))  # 0 = sin margen de emergencia
TANDA = MODE in ("piramide", "noreabre")
VARIANTES = json.loads(os.environ.get("VARIANTES", "{}")) if MODE == "noreabre" else {}
HEDGE_BAND = float(os.environ.get("HEDGE_BAND", "0.05"))
LEV_CAP = 5.0
API = "https://api.hyperliquid.xyz/info"
H = 3600_000; Q = 900_000

def log(kind, obj):
    print(f"{PFX} {kind} {json.dumps(obj, separators=(',', ':'), default=lambda x: round(x, 6) if isinstance(x, float) else str(x))}", flush=True)

def post(body, tries=6):
    for a in range(tries):
        try:
            r = urllib.request.Request(API, data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
            return json.load(urllib.request.urlopen(r, timeout=30))
        except Exception as e:
            if a == tries - 1: raise
            time.sleep(2 * (a + 1))

CANDLES = {}   # coin -> list [t, o, h, l, c, v] de 15 min, ordenado
META = {}      # coin -> dict(lev, oi_usd, vol_usd)

def refresh_meta():
    m, ctx = post({"type": "metaAndAssetCtxs"})
    out = {}
    for a, c in zip(m["universe"], ctx):
        if a.get("isDelisted"): continue
        px = float(c.get("markPx") or 0)
        out[a["name"]] = dict(lev=int(a["maxLeverage"]), oi_usd=float(c.get("openInterest") or 0) * px, vol_usd=float(c.get("dayNtlVlm") or 0))
    META.clear(); META.update(out)

def candidates():
    # monedas a seguir (con margen: se filtra fino por día con las velas)
    out = [c for c, m in META.items() if m["lev"] >= LEV_MIN and m["vol_usd"] >= VOL_MIN * 0.3]
    if any(v.get("hedge") for v in VARIANTES.values()) and "BTC" in META and "BTC" not in out: out.append("BTC")
    return out

def fetch(coin, start):
    out = []; s = start; end = int(time.time() * 1000)
    while s < end:
        d = post({"type": "candleSnapshot", "req": {"coin": coin, "interval": "15m", "startTime": s, "endTime": end}})
        if not d: break
        out += [[int(x["t"]), float(x["o"]), float(x["h"]), float(x["l"]), float(x["c"]), float(x["v"])] for x in d]
        s = int(d[-1]["t"]) + 1
        if len(d) < 50: break
    return out

def update_candles():
    need_from = INICIO_MS - 10 * 86400_000
    for c in candidates():
        cur = CANDLES.get(c)
        try:
            if not cur:
                CANDLES[c] = fetch(c, need_from)
            else:
                new = fetch(c, cur[-1][0])
                if new:
                    while cur and cur[-1][0] >= new[0][0]: cur.pop()
                    cur += new
        except Exception as e:
            log("ERROR", {"donde": "velas", "moneda": c, "error": str(e)[:120]})

# ---------- indicadores por hora ----------
def hourly(coin):
    """cierres de 1 h (al cierre de cada hora) y volumen USD por hora: dict hora_ms -> (close, vol_usd)"""
    out = {}
    for t, o, h, l, c, v in CANDLES.get(coin, []):
        hh = (t // H) * H
        prev = out.get(hh, (c, 0.0))
        out[hh] = (c, prev[1] + v * c)  # el cierre queda el de la última vela de 15 min de la hora
    return out

def build_ind(coin):
    hr = hourly(coin); ts = sorted(hr)
    closes = [hr[t][0] for t in ts]; vols = [hr[t][1] for t in ts]
    ind = {}
    bbw = [None] * len(ts); mid = [None] * len(ts)
    for i in range(len(ts)):
        if i >= 19:
            w = closes[i - 19:i + 1]; m = sum(w) / 20; sd = statistics.pstdev(w)
            mid[i] = m; bbw[i] = 4 * sd / m if m > 0 else None
    for i, t in enumerate(ts):
        d = {"c": closes[i], "mid": mid[i]}
        # percentil del ancho de banda en 168 h
        if i >= 187 and all(x is not None for x in bbw[i - 167:i + 1]):
            win = bbw[i - 167:i + 1]; d["bbp"] = sum(1 for x in win if x < bbw[i]) / 168
        # σ diaria (retornos de 1 h, 7 días) y volumen diario mediano de 7 días
        if i >= 168:
            rr = [math.log(closes[j] / closes[j - 1]) for j in range(i - 167, i + 1) if closes[j - 1] > 0]
            d["sig"] = statistics.pstdev(rr) * math.sqrt(24) if len(rr) > 10 else 0
            days = [sum(vols[i - 23 - 24 * k:i + 1 - 24 * k]) for k in range(7)]
            d["vol_dia"] = statistics.median(days)
        ind[t + H] = d   # disponible al cierre de la hora (t + 1 h)
    return ind

# ---------- simulación ----------
class Leg:
    def __init__(s, coin, side, px, notional, t):
        s.coin, s.side, s.t = coin, side, t
        s.units = notional / px; s.cost = notional; s.peak = px; s.open = True; s.adds = 0
        s.fees = notional * FEE; s.add_notional = 0.0; s.pnl = 0.0; s.how = ""
    @property
    def avg(s): return s.cost / s.units
    def upnl(s, px): return s.side * (px - s.avg) * s.units
    def notional(s, px): return s.units * px

def simulate(now_ms, adds=None, reopen=None, emerg=None, trail=None, hedge=0.0):
    ADDSL = ADDS if adds is None else adds
    TR = TRAIL if trail is None else trail
    hb = 0.0; btc_prev = None; hedge_pnl = 0.0; hedge_fees = 0.0; n_hedge = 0
    REOPEN = REABRIR if reopen is None else reopen
    EMX = EMERG_X if emerg is None else emerg
    n_emerg = 0
    coins = [c for c in CANDLES if CANDLES[c]]
    IND = {c: build_ind(c) for c in coins}
    BARS = {c: {b[0]: b for b in CANDLES[c]} for c in coins}
    eq_cash = {1: CAPITAL / 2, -1: CAPITAL / 2}
    ops = []; closed_pnl = 0.0; fees_total = 0.0; n_closed_legs = 0; n_trail = 0; n_plazo = 0
    n_entries = 0; n_adds = 0; add_pnl = 0.0; liqs = 0; universe = []; uni_day = None
    max_use = {1: 0.0, -1: 0.0}; last_px = {}
    events = []
    t = (INICIO_MS // Q) * Q - Q   # la vela que cierra en INICIO_MS ya cuenta (tanda de esa hora)
    end = (now_ms // Q) * Q - Q   # última vela cerrada
    def lev_of(c): return min(LEV_CAP, META.get(c, {}).get("lev", 5))
    def wallet_eq(side, pxmap):
        return eq_cash[side] + sum(lg.upnl(pxmap.get(lg.coin, lg.avg)) for o in ops for lg in o["legs"] if lg.open and lg.side == side)
    def wallet_notional(side, pxmap):
        return sum(lg.notional(pxmap.get(lg.coin, lg.avg)) for o in ops for lg in o["legs"] if lg.open and lg.side == side)
    def close_leg(op, lg, px, how, tt):
        nonlocal closed_pnl, fees_total, n_closed_legs, n_trail, n_plazo, add_pnl
        fee = lg.notional(px) * FEE
        lg.pnl = lg.upnl(px) - lg.fees - fee; lg.open = False; lg.how = how
        eq_cash[lg.side] += lg.pnl; closed_pnl += lg.pnl; fees_total += lg.fees + fee
        n_closed_legs += 1; n_trail += how == "trail"; n_plazo += how == "plazo"
        if lg.adds:
            # aporte de los añadidos: lo que ganó la posición completa menos lo que habría ganado solo la entrada original
            base_units = lg.base_notional / lg.base_px
            base = lg.side * (px - lg.base_px) * base_units - lg.base_notional * FEE - base_units * px * FEE
            add_pnl += lg.pnl - base
        events.append(("CIERRE", tt, {"moneda": lg.coin, "lado": "long" if lg.side == 1 else "short", "como": how, "pnl": lg.pnl, "anadidos": lg.adds}))
    def open_op(c, px, tt, tanda=None):
        nonlocal n_entries
        legs = []
        for side in (1, -1):
            lg = Leg(c, side, px, LEG, tt); lg.base_px = px; lg.base_notional = LEG; legs.append(lg)
        op = {"c": c, "t": tt, "legs": legs, "tanda": tanda}
        ops.append(op); n_entries += 1
        events.append(("ENTRADA", tt, {"moneda": c, "precio": px, "nocional_pierna": LEG}))
        return op
    while t <= end:
        pxmap = {}
        for c in coins:
            b = BARS[c].get(t)
            if b: pxmap[c] = b[4]; last_px[c] = b[4]
            elif c in last_px: pxmap[c] = last_px[c]
        if hedge and "BTC" in pxmap:
            if btc_prev is not None and hb:
                g = hb * (pxmap["BTC"] - btc_prev); eq_cash[1] += g / 2; eq_cash[-1] += g / 2; hedge_pnl += g
            btc_prev = pxmap["BTC"]
        hour_close = (t + Q) % H == 0   # esta vela cierra la hora
        hclose_ms = t + Q
        # ---- universo (diario a la hora de entrada, o al inicio)
        if hour_close and (uni_day is None or ((hclose_ms // H) % 24 == ENTRY_H and uni_day != hclose_ms // 86400_000)):
            cand = []
            for c in coins:
                d = IND[c].get(hclose_ms)
                if not d or "sig" not in d: continue
                m = META.get(c, {})
                if m.get("lev", 0) < LEV_MIN: continue
                if MODE == "compresion":
                    if d.get("vol_dia", 0) < VOL_MIN or m.get("oi_usd", 0) < OI_MIN or d["sig"] < SIG_MIN: continue
                cand.append((d["sig"], c))
            cand.sort(reverse=True)
            if MODE == "compresion": universe = [c for _, c in cand]
            else: universe = [c for _, c in cand[:max(1, round(len(cand) * TOP_FRAC))]]
            uni_day = hclose_ms // 86400_000
            events.append(("UNIVERSO", hclose_ms, {"n": len(universe), "monedas": universe}))
            # ---- tanda diaria (piramide)
            if TANDA and (hclose_ms // H) % 24 == ENTRY_H:
                for c in universe:
                    if c in pxmap: open_op(c, pxmap[c], hclose_ms, tanda=hclose_ms)
        # ---- gestión vela por vela (con el pico de velas anteriores: peor caso)
        for op in ops:
            if op.get("done") or op["t"] > t: continue
            c = op["c"]; b = BARS[c].get(t)
            if not b: continue
            _, o_, hi, lo, cl, _ = b
            exp_from = op["tanda"] if op.get("tanda") else op["t"]
            expire = t + Q - exp_from >= HOLD_H * H
            for lg in op["legs"]:
                if not lg.open: continue
                if expire: close_leg(op, lg, cl, "plazo", t + Q); continue
                a = lg.avg
                if lg.side == 1:
                    st = lg.peak * (1 - TR)
                    if lg.peak >= a * (1 + TR) and lo <= st and st > a: close_leg(op, lg, st, "trail", t + Q)
                    else: lg.peak = max(lg.peak, hi)
                else:
                    st = lg.peak * (1 + TR)
                    if lg.peak <= a * (1 - TR) and hi >= st and st < a: close_leg(op, lg, st, "trail", t + Q)
                    else: lg.peak = min(lg.peak, lo)
            if not any(lg.open for lg in op["legs"]):
                op["done"] = True
                # igualar carteras
                tot = eq_cash[1] + eq_cash[-1]
                ue = {s: sum(lg.upnl(pxmap.get(lg.coin, lg.avg)) for o2 in ops for lg in o2["legs"] if lg.open and lg.side == s) for s in (1, -1)}
                target = (tot + ue[1] + ue[-1]) / 2
                eq_cash[1] = target - ue[1]; eq_cash[-1] = target - ue[-1]
                if TANDA and REOPEN and not expire and op.get("tanda") and c in pxmap:
                    nb = BARS[c].get(t + Q)
                    if nb is not None or t + Q <= end:
                        no = open_op(c, pxmap[c], t + Q, tanda=op["tanda"])
        # ---- al cierre de la hora: entradas por compresión / añadidos
        if hour_close:
            if MODE == "compresion":
                busy = {o["c"] for o in ops if not o.get("done")}
                n_open = sum(1 for o in ops if not o.get("done"))
                for c in universe:
                    if c in busy or n_open >= MAXOPS or c not in pxmap: continue
                    d = IND[c].get(hclose_ms)
                    if d and d.get("bbp") is not None and d["bbp"] <= BB_PCT:
                        # margen: que ninguna cartera pase de 5x
                        ok = all(wallet_notional(s, pxmap) + LEG <= LEV_CAP * max(wallet_eq(s, pxmap), 1e-9) for s in (1, -1))
                        if ok: open_op(c, pxmap[c], hclose_ms); n_open += 1; busy.add(c)
            else:
                for op in ops:
                    if op.get("done"): continue
                    c = op["c"]; d = IND[c].get(hclose_ms); dp = IND[c].get(hclose_ms - H)
                    if not d or not dp or d.get("mid") is None or dp.get("mid") is None: continue
                    for lg in op["legs"]:
                        if not lg.open or lg.adds >= len(ADDSL): continue
                        px = d["c"]
                        crossed = (dp["c"] <= dp["mid"] < px and d["c"] > d["mid"]) if lg.side == 1 else (dp["c"] >= dp["mid"] > px and d["c"] < d["mid"])
                        if not crossed or lg.upnl(px) <= 0: continue
                        add = lg.base_notional * ADDSL[lg.adds]
                        if wallet_notional(lg.side, pxmap) + add > LEV_CAP * max(wallet_eq(lg.side, pxmap), 1e-9): continue
                        lg.units += add / px; lg.cost += add; lg.fees += add * FEE; lg.adds += 1; n_adds += 1
                        events.append(("ANADIDO", hclose_ms, {"moneda": c, "lado": "long" if lg.side == 1 else "short", "n": lg.adds, "usd": add, "precio": px, "promedio": lg.avg}))
        # ---- cobertura del neto con BTC (al cierre de la hora)
        if hedge and hour_close and "BTC" in pxmap:
            net = wallet_notional(1, pxmap) - wallet_notional(-1, pxmap); tgt = -hedge * net; cur = hb * pxmap["BTC"]
            eqt = wallet_eq(1, pxmap) + wallet_eq(-1, pxmap)
            if abs(tgt - cur) > HEDGE_BAND * max(eqt, 1.0):
                f = abs(tgt - cur) * FEE; eq_cash[1] -= f / 2; eq_cash[-1] -= f / 2; hedge_fees += f; fees_total += f
                hb = tgt / pxmap["BTC"]; n_hedge += 1
                events.append(("COBERTURA", hclose_ms, {"neto_usd": net, "btc_usd": tgt, "precio": pxmap["BTC"]}))
        # ---- margen de emergencia: igualar margen/mantenimiento si una cartera baja de EMX (como live-todas)
        if EMX > 0:
            mmk = {s: sum(lg.notional(pxmap.get(lg.coin, lg.avg)) / (2 * META.get(lg.coin, {}).get("lev", 5)) for o in ops for lg in o["legs"] if lg.open and lg.side == s) for s in (1, -1)}
            eqk = {s: wallet_eq(s, pxmap) for s in (1, -1)}
            rk = {s: (eqk[s] / mmk[s] if mmk[s] > 0 else float("inf")) for s in (1, -1)}
            if min(rk.values()) < EMX and mmk[1] + mmk[-1] > 0:
                d = (eqk[-1] * mmk[1] - eqk[1] * mmk[-1]) / (mmk[1] + mmk[-1])  # > 0: de shorts a longs
                eq_cash[1] += d; eq_cash[-1] -= d; n_emerg += 1
        # ---- liquidación por cartera (peor precio de la vela)
        for s in (1, -1):
            worst = {}
            for o in ops:
                if o.get("done"): continue
                b = BARS[o["c"]].get(t)
                if b: worst[o["c"]] = b[3] if s == 1 else b[2]
            eqw = wallet_eq(s, {**pxmap, **worst})
            mm = sum(lg.notional(pxmap.get(lg.coin, lg.avg)) / (2 * META.get(lg.coin, {}).get("lev", 5)) for o in ops for lg in o["legs"] if lg.open and lg.side == s)
            notl = wallet_notional(s, pxmap); weq = wallet_eq(s, pxmap)
            if weq > 0: max_use[s] = max(max_use[s], notl / weq)
            if mm > 0 and eqw <= mm:
                liqs += 1
                for o in ops:
                    for lg in o["legs"]:
                        if lg.open and lg.side == s: close_leg(o, lg, worst.get(lg.coin, pxmap.get(lg.coin)), "liq", t + Q)
                events.append(("LIQ", t + Q, {"cartera": "long" if s == 1 else "short"}))
        t += Q
    pxmap = {c: last_px[c] for c in last_px}
    upnl = {s: sum(lg.upnl(pxmap.get(lg.coin, lg.avg)) for o in ops for lg in o["legs"] if lg.open and lg.side == s) for s in (1, -1)}
    open_legs = [lg for o in ops for lg in o["legs"] if lg.open]
    eq_long = eq_cash[1] + upnl[1]; eq_short = eq_cash[-1] + upnl[-1]
    equity = eq_long + eq_short
    days = max((end + Q - INICIO_MS) / 86400_000, 1e-9)
    summ = {
        "estrategia": {"compresion": "Tijera compresión (universo ampliado)", "noreabre": "Tijera nunca reabrir + margen de emergencia"}.get(MODE, "Tijera piramide (regla actual + añadidos)") if (reopen is None and emerg is None) else ("réplica " + ("reabriendo" if REOPEN else "sin reabrir") + (" con" if EMX > 0 else " sin") + " margen de emergencia"),
        "inicio": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(INICIO_MS / 1000)),
        "ultima_vela": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime((end + Q) / 1000)),
        "dias": days, "capital_usd": CAPITAL, "equity_total": equity, "equity_long": eq_long, "equity_short": eq_short,
        "pnl_usd": equity - CAPITAL, "pnl_pct": 100 * (equity / CAPITAL - 1),
        "pct_dia": 100 * ((equity / CAPITAL) ** (1 / days) - 1) if equity > 0 else None,
        "pnl_cerrado_usd": closed_pnl, "no_realizado_usd": upnl[1] + upnl[-1], "comisiones_usd": fees_total,
        "operaciones_abiertas": sum(1 for o in ops if not o.get("done")), "piernas_abiertas": len(open_legs),
        "piernas_cerradas": n_closed_legs, "piernas_trailing": n_trail, "piernas_plazo": n_plazo,
        "entradas": n_entries, "universo_n": len(universe), "universo": universe,
        "uso_cartera_long_x": wallet_notional(1, pxmap) / eq_long if eq_long > 0 else None,
        "uso_cartera_short_x": wallet_notional(-1, pxmap) / eq_short if eq_short > 0 else None,
        "uso_max_long_x": max_use[1], "uso_max_short_x": max_use[-1], "liquidaciones": liqs,
        "funding": "no incluido", "reabre": REOPEN, "margen_emergencia_x": EMX, "emergencias_margen": n_emerg,
    }
    if hedge:
        summ.update({"cobertura_btc": hedge, "cobertura_btc_usd": hb * pxmap.get("BTC", 0), "cobertura_pnl_usd": hedge_pnl - hedge_fees,
                     "cobertura_comisiones_usd": hedge_fees, "cobertura_reajustes": n_hedge,
                     "neto_usd": wallet_notional(1, pxmap) - wallet_notional(-1, pxmap)})
    if trail is not None: summ["trail"] = TR
    if MODE == "noreabre":
        pass
    elif MODE == "piramide":
        summ.update({"anadidos": n_adds, "aporte_anadidos_cerrados_usd": add_pnl,
                     "piernas_abiertas_con_anadidos": sum(1 for lg in open_legs if lg.adds)})
    else:
        summ.update({"entradas_por_compresion": n_entries, "regla": f"BB(20,1h) percentil<= {BB_PCT} de 168 h; lev>={LEV_MIN}; vol diario>={VOL_MIN:.0f}; OI>={OI_MIN:.0f}; σ diaria>={SIG_MIN}"})
    return summ, events

def main():
    log("ARRANQUE", {"modo": MODE, "inicio_ms": INICIO_MS, "capital": CAPITAL, "pierna_usd": LEG, "trail": TRAIL, "plazo_h": HOLD_H, "reabrir": REABRIR, "margen_emergencia_x": EMERG_X})
    seen = set(); last_resumen_h = None; last_meta = 0; first = True
    while True:
        try:
            if time.time() - last_meta > 6 * 3600 or not META:
                refresh_meta(); last_meta = time.time()
            update_candles()
            now_ms = int(time.time() * 1000)
            summ, events = simulate(now_ms)
            if MODE == "noreabre":
                b, _ = simulate(now_ms, reopen=True, emerg=0.0)
                summ["regla_actual"] = {k: b[k] for k in ("equity_total", "pnl_usd", "pnl_pct", "pct_dia", "pnl_cerrado_usd", "no_realizado_usd", "piernas_abiertas", "piernas_cerradas", "uso_max_long_x", "uso_max_short_x", "liquidaciones")}
                summ["diferencia_vs_regla_actual_usd"] = summ["pnl_usd"] - b["pnl_usd"]
                if VARIANTES:
                    vs = {}
                    for name, v in VARIANTES.items():
                        r, _ = simulate(now_ms, trail=v.get("trail"), hedge=float(v.get("hedge", 0)))
                        vs[name] = {k: r[k] for k in ("pnl_usd", "pct_dia", "pnl_cerrado_usd", "no_realizado_usd", "comisiones_usd", "piernas_abiertas", "piernas_cerradas", "piernas_trailing", "piernas_plazo", "uso_max_long_x", "uso_max_short_x", "liquidaciones", "trail", "cobertura_btc", "cobertura_btc_usd", "cobertura_pnl_usd", "cobertura_reajustes", "neto_usd") if k in r}
                        vs[name]["diferencia_vs_nunca_reabrir_usd"] = r["pnl_usd"] - summ["pnl_usd"]
                    summ["variantes"] = vs
            if MODE == "piramide" and ADDS:
                b, _ = simulate(now_ms, adds=[])
                summ["base_sin_anadidos"] = {k: b[k] for k in ("equity_total", "pnl_usd", "pnl_pct", "pct_dia", "pnl_cerrado_usd", "no_realizado_usd", "piernas_cerradas", "uso_max_long_x", "uso_max_short_x", "liquidaciones")}
                summ["diferencia_por_anadidos_usd"] = summ["pnl_usd"] - b["pnl_usd"]
            for kind, tt, obj in events:
                key = (kind, tt, json.dumps(obj, sort_keys=True, default=str)[:200])
                if key in seen: continue
                seen.add(key)
                if first and kind in ("CIERRE", "ANADIDO", "ENTRADA"): continue  # en el arranque solo resumen
                obj = {"t": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(tt / 1000)), **obj}
                log(kind, obj)
            h = int(time.time() // 3600)
            if first or h != last_resumen_h:
                if first: log("RECONSTRUIDO", {"eventos": len(events)})
                log("RESUMEN", summ); last_resumen_h = h; first = False
        except Exception as e:
            log("ERROR", {"donde": "ciclo", "error": str(e)[:200]})
        # siguiente vela de 15 min + 20 s
        now = time.time(); nxt = (now // 900 + 1) * 900 + 20
        time.sleep(max(30, nxt - now))

if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "once":
        refresh_meta(); update_candles(); s, ev = simulate(int(time.time() * 1000))
        for name, v in VARIANTES.items():
            r, _ = simulate(int(time.time() * 1000), trail=v.get("trail"), hedge=float(v.get("hedge", 0)))
            print(name, json.dumps({k: r[k] for k in r if k not in ("universo", "estrategia")}, default=str))
        print(json.dumps(s, indent=1, default=str)[:3000]); print("eventos", len(ev))
    else:
        main()
