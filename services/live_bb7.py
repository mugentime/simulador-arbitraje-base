# live-bb7: Bollinger 5m 7 monedas en Hyperliquid con dinero real (Jose 2026-12-09).
# Mismas reglas que paper-bb7 (congeladas 2026-12-08): media y σ poblacional de 100 cierres; señal cuando el cierre cruza
# bajo media − 3.6σ → largo; TP = entrada × (1 + 9·σ/cierre) límite post-only; salida a las 12 h; "liquidación" propia al
# nivel del paper (−(20 % − mantenimiento)); máximo 10 lotes abiertos en total.
# Cuenta APARTE de la del bot principal (que tiene el corto de ETH de la beefy-op): la llave se genera aquí la primera vez,
# se guarda en /data/key_bb7.json y nunca se imprime. Sin fondos no opera.
# Variables: NOTIONAL_USD (15), LEVERAGE (5), MAX_OPEN (10), LIVE_ENTRIES (1 = abre; 0 = solo gestiona salidas),
# CLOSE_ALL (1 = cierra todo y no abre), MIN_EQUITY_USD (25: debajo no abre nuevas).
# RESUMEN (2026-12-14): metido_usd = fondeo + depósitos − retiros, leído del ledger de Hyperliquid (userNonFundingLedgerUpdates,
# cada 10 min, guardado en el estado); DEPOSITOS_EXTRA_USD (opcional) se suma como respaldo. ganancia_usd = valor_cuenta_usd −
# metido_usd; valor_cuenta_usd = USDC total del spot (cuenta unificada; ya trae el PnL abierto). Log "DEPOSITO +$X (metido ahora $Y)".
# LOTE FIJO (Jose 2026-12-15): NOTIONAL_BASE=metido → el nocional es NOTIONAL_PCT × lo metido (fondeo + depósitos − retiros),
# no × el valor de la cuenta: no crece con las ganancias ni baja con las pérdidas, solo con depósitos/retiros. Backtest de 6 meses
# (doc 102): fijo 50 % del inicial +76 % / caída −40 %, contra 30.725 % de la cuenta reinvirtiendo +43 % / −40 %.
# REAJUSTE (Jose 2026-12-17): si el valor de la cuenta se aleja más de LOTE_REAJUSTE_USD ($49) de la base del lote, en ganancia
# o en pérdida, la base pasa al valor de la cuenta (escalón); log "LOTE REAJUSTE". RESUMEN: lote_base_usd.
# Sin la variable (o "cuenta") sigue como antes. El tope de margen libre (free ≥ lote/5 × 1.2) se mantiene.
import os, json, time, math, threading, statistics, traceback
from http.server import BaseHTTPRequestHandler, HTTPServer
from eth_account import Account
from hyperliquid.info import Info
from hyperliquid.exchange import Exchange
from hyperliquid.utils import constants

DATA = os.environ.get("DATA_DIR", "/data")
COINS = ["ARB", "BTC", "ETH", "SOL", "DOGE", "WIF", "OP"]
N, K, TPM, HOLD_MS = 100, 3.6, 9.0, 12 * 3600_000
NOTIONAL = float(os.environ.get("NOTIONAL_USD", "15"))  # con NOTIONAL_PCT > 0 es el mínimo por operación
NOTIONAL_PCT = float(os.environ.get("NOTIONAL_PCT", "0"))  # Jose 2026-12-11: monto por operación proporcional a la cuenta (como TECHO LENTO)
NOTIONAL_BASE = os.environ.get("NOTIONAL_BASE", "cuenta").strip().lower()  # Jose 2026-12-15: "metido" = lote fijo sobre lo metido
LOTE_REAJUSTE = float(os.environ.get("LOTE_REAJUSTE_USD", "49"))  # Jose 2026-12-17: si la cuenta se aleja más de esto, el lote se reajusta
LEV = int(os.environ.get("LEVERAGE", "5"))
MAX_OPEN = int(os.environ.get("MAX_OPEN", "10"))
MIN_EQ = float(os.environ.get("MIN_EQUITY_USD", "25"))
ENTRIES = os.environ.get("LIVE_ENTRIES", "1") == "1"
CLOSE_ALL = os.environ.get("CLOSE_ALL", "0") == "1"
FEE_T, FEE_M = 0.00045, 0.00015
STATE_F, KEY_F = f"{DATA}/state_live_bb7.json", f"{DATA}/key_bb7.json"


def op_usd(eq):
    """Nocional por operación: NOTIONAL_PCT × base, nunca menos de NOTIONAL_USD.
    Base = lote_base(eq) si NOTIONAL_BASE=metido (lote fijo con reajuste por escalones), si no el valor de la cuenta."""
    if NOTIONAL_PCT > 0:
        base = None
        if NOTIONAL_BASE == "metido":
            try:
                base = lote_base(eq)
            except Exception:
                base = None
        if base is None:
            base = eq if eq and eq > 0 else None
        if base:
            return max(NOTIONAL, math.floor(base * NOTIONAL_PCT * 100) / 100)
    return NOTIONAL


def lote_base(eq):
    """Base del lote fijo (Jose 2026-12-17: "si la cuenta cambia más de 49 dólares los notional también tienen que cambiar").
    Arranca en lo metido; un depósito o retiro la mueve lo mismo que lo metido; y si el valor de la cuenta se aleja más de
    LOTE_REAJUSTE_USD (49) de la base, en ganancia o en pérdida, la base pasa a ser el valor de la cuenta (nuevo escalón)."""
    m = metido()
    if not m or m <= 0:
        return None
    if st.get("lote_base") is None:
        st["lote_base"], st["lote_metido"] = m, m
        log(f"LOTE base ${m:.2f} (lo metido) · reajuste si la cuenta se aleja más de ${LOTE_REAJUSTE:.0f}")
        save()
    if abs(m - st["lote_metido"]) > 1e-6:
        antes = st["lote_base"]
        st["lote_base"] = max(0.0, st["lote_base"] + (m - st["lote_metido"]))
        st["lote_metido"] = m
        # el valor de la cuenta sube/baja antes de que el ledger (cada 10 min) vea el movimiento: si ya hubo un REAJUSTE por
        # ese mismo dinero, no se cuenta dos veces (la base queda en el valor de la cuenta)
        if eq and eq > 0 and abs(eq - st["lote_base"]) > LOTE_REAJUSTE:
            st["lote_base"] = round(eq, 4)
        log(f"LOTE base ${antes:.2f} → ${st['lote_base']:.2f} (depósito/retiro: metido ahora ${m:.2f})")
        save()
    if eq and eq > 0 and abs(eq - st["lote_base"]) > LOTE_REAJUSTE:
        antes = st["lote_base"]
        st["lote_base"] = round(eq, 4)
        log(f"LOTE REAJUSTE base ${antes:.2f} → ${eq:.2f} (la cuenta se movió ${eq - antes:+.2f}, más de ${LOTE_REAJUSTE:.0f})"
            f" · lote ${max(NOTIONAL, math.floor(eq * NOTIONAL_PCT * 100) / 100):.2f}")
        save()
    return st["lote_base"]


def log(*a):
    print(time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime()), *a, flush=True)


def mx(ms):
    return time.strftime("%Y-%m-%d %H:%M MX", time.gmtime(ms / 1000 - 6 * 3600))


# ---------- llave propia ----------
os.makedirs(DATA, exist_ok=True)
if os.path.exists(KEY_F):
    acct = Account.from_key(json.load(open(KEY_F))["k"])
else:
    acct = Account.create()
    with open(KEY_F + ".tmp", "w") as f:
        json.dump({"k": acct.key.hex(), "address": acct.address, "creada": int(time.time() * 1000)}, f)
    os.chmod(KEY_F + ".tmp", 0o600)
    os.replace(KEY_F + ".tmp", KEY_F)
ME = acct.address

info = Info(constants.MAINNET_API_URL, skip_ws=True)
ex = None  # Exchange se crea cuando la cuenta existe (el constructor consulta metadatos)
meta = {u["name"]: u for u in info.meta()["universe"] if u["name"] in COINS}
SZD = {c: meta[c]["szDecimals"] for c in COINS}
MAXLEV = {c: meta[c]["maxLeverage"] for c in COINS}

st = {"lots": [], "trades": [], "omitidas": 0, "senales": 0, "senales_moneda": {}, "last_candle": {}, "capital_base": None,
      "fondeada_t": None, "lev_ok": [], "max_abiertas": 0, "peor_caida_usd": 0.0, "pico_usd": None, "errores": 0}
if os.path.exists(STATE_F):
    st.update(json.load(open(STATE_F)))


def save():
    with open(STATE_F + ".tmp", "w") as f:
        json.dump(st, f)
    os.replace(STATE_F + ".tmp", STATE_F)


def retry(fn, *a, tries=4, **k):
    for i in range(tries):
        try:
            return fn(*a, **k)
        except Exception as e:
            msg = str(e)
            if i == tries - 1:
                raise
            time.sleep(3 * (i + 1) if "429" not in msg else 10 * (i + 1))


def round_px(px, c):
    px = float(f"{px:.5g}")
    return round(px, max(0, 6 - SZD[c]))


def round_sz_up(sz, c):
    q = 10 ** SZD[c]
    return math.ceil(sz * q - 1e-9) / q


# ---------- cuenta ----------
def account():
    """Valor de la cuenta (USD), margen libre aproximado, posiciones por moneda."""
    cs = retry(info.user_state, ME)
    spot = retry(info.spot_user_state, ME)
    usdc = next((b for b in spot.get("balances", []) if b["coin"] == "USDC"), None)
    try:
        mode = retry(info.post, "/info", {"type": "userAbstraction", "user": ME})
    except Exception:
        mode = None
    perp_val = float(cs["marginSummary"]["accountValue"])
    used = float(cs["marginSummary"]["totalMarginUsed"])
    if mode in ("unifiedAccount", "portfolioMargin") and usdc:
        eq = float(usdc["total"])  # el spot ya trae el PnL abierto
    else:
        eq = perp_val + (float(usdc["total"]) - float(usdc["hold"]) if usdc else 0.0)
    pos = {p["position"]["coin"]: float(p["position"]["szi"]) for p in cs["assetPositions"]}
    upnl = sum(float(p["position"]["unrealizedPnl"]) for p in cs["assetPositions"])
    # Valor para el RESUMEN (revisado 2026-12-14 con datos reales). En la cuenta unificada el accountValue del perp es solo el
    # margen; el USDC total del spot YA incluye el PnL abierto (spot − PnL abierto se queda fijo mientras el precio se mueve),
    # así que el total es el USDC total del spot, sin volver a sumar el PnL. Es el mismo número que "equity".
    valor = eq
    return {"equity": eq, "valor": valor, "used": used, "free": eq - used, "pos": pos, "upnl": upnl, "mode": mode}


# ---------- lo metido (fondeo + depósitos − retiros), Jose 2026-12-14 ----------
DEPOSITOS_EXTRA = float(os.environ.get("DEPOSITOS_EXTRA_USD", "0") or 0)  # respaldo manual, se suma a lo metido
LEDGER_EVERY_S = 600
ME_L = ME.lower()


def ledger_mov(u):
    """Movimiento de dinero que entra (+) o sale (−) de esta cuenta, o None. Sin PnL, comisiones de trading ni funding."""
    d = u.get("delta", {})
    ty = d.get("type")
    src, dst = (d.get("user") or "").lower(), (d.get("destination") or "").lower()
    fee = float(d.get("fee") or 0)
    if ty == "deposit":
        usd = float(d.get("usdc", 0))
    elif ty == "withdraw":
        usd = -(float(d.get("usdc", 0)) + fee)
    elif ty in ("send", "spotTransfer", "internalTransfer", "subAccountTransfer"):
        if ty == "send":
            amt = float(d["amount"]) if d.get("token") == "USDC" else float(d.get("usdcValue") or 0)
            if d.get("feeToken") not in (None, "", "USDC"):
                fee = 0.0
        elif ty == "spotTransfer":
            amt = float(d.get("usdcValue") or 0)
        else:
            amt = float(d.get("usdc", 0))
        if src == dst:
            return None  # entre dex/spot de la misma cuenta
        if dst == ME_L:
            usd = amt  # lo que llega; la comisión la paga quien envía
        elif src == ME_L:
            usd = -(amt + fee)
        else:
            return None
    else:
        return None  # accountClassTransfer (spot↔perp propio), vaults, etc.
    if abs(usd) < 1e-9:
        return None
    return {"t": int(u["time"]), "hash": u.get("hash"), "tipo": ty, "usd": round(usd, 6),
            "de": src or None, "para": dst or None}


def refresh_ledger(force=False):
    """Lee userNonFundingLedgerUpdates (incremental) y guarda los movimientos en el estado. Escribe DEPOSITO/RETIRO al ver uno nuevo."""
    L = st.setdefault("ledger", {"hasta": None, "movs": [], "t_consulta": 0})
    if not force and time.time() - L["t_consulta"] < LEDGER_EVERY_S:
        return False
    start = 0 if L["hasta"] is None else max(0, L["hasta"] - 300_000)
    vistos = {(m["hash"], m["tipo"], m["usd"]) for m in L["movs"]}
    nuevos, hasta = [], L["hasta"] or 0
    while True:
        r = retry(info.post, "/info", {"type": "userNonFundingLedgerUpdates", "user": ME, "startTime": start})
        if not r:
            break
        for u in r:
            hasta = max(hasta, int(u["time"]))
            m = ledger_mov(u)
            if m and (m["hash"], m["tipo"], m["usd"]) not in vistos:
                vistos.add((m["hash"], m["tipo"], m["usd"]))
                nuevos.append(m)
        if len(r) < 500:
            break
        start = max(int(u["time"]) for u in r) + 1
    L["t_consulta"], L["hasta"] = time.time(), hasta or L["hasta"]
    for m in sorted(nuevos, key=lambda x: x["t"]):
        L["movs"].append(m)
        st["metido_usd"] = metido()
        if m["usd"] > 0:
            log(f"DEPOSITO +${m['usd']:.2f} (metido ahora ${st['metido_usd']:.2f})")
        else:
            log(f"RETIRO -${-m['usd']:.2f} (metido ahora ${st['metido_usd']:.2f})")
    st["metido_usd"] = metido()
    save()
    return bool(nuevos)


def metido():
    movs = st.get("ledger", {}).get("movs", [])
    base = sum(m["usd"] for m in movs) if movs else (st["capital_base"] or 0.0)  # sin ledger: el fondeo detectado
    return round(base + DEPOSITOS_EXTRA, 6)


def depositos_lista():
    out = [{"fecha_mx": mx(m["t"]), "monto_usd": round(m["usd"], 4), "tipo": m["tipo"]} for m in st.get("ledger", {}).get("movs", [])]
    if DEPOSITOS_EXTRA:
        out.append({"fecha_mx": None, "monto_usd": DEPOSITOS_EXTRA, "tipo": "DEPOSITOS_EXTRA_USD"})
    return out


def exchange():
    global ex
    if ex is None:
        ex = Exchange(acct, constants.MAINNET_API_URL, account_address=ME)
    return ex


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


# ---------- señales ----------
def candles(c, n_needed=N + 3):
    now = int(time.time() * 1000)
    d = retry(info.candles_snapshot, c, "5m", now - (n_needed + 2) * 300_000, now)
    return [x for x in d if x["T"] < now]


def signal(cs):
    cl = [float(x["c"]) for x in cs]
    if len(cl) < N + 1:
        return None
    def band(i):
        w = cl[i - N + 1:i + 1]
        m = sum(w) / N
        s = statistics.pstdev(w)
        return m - K * s, m, s
    b1, m1, s1 = band(len(cl) - 1)
    b0, _, _ = band(len(cl) - 2)
    last = cs[-1]
    hit = cl[-1] < b1 and cl[-2] >= b0
    return {"t": last["t"], "T": last["T"], "c": cl[-1], "b": b1, "m": m1, "sig_pct": s1 / cl[-1], "hit": hit}


# ---------- operaciones ----------
def open_lot(c, sg, acc):
    E = exchange()
    if c not in st["lev_ok"]:
        lev = min(LEV, MAXLEV[c])
        r = E.update_leverage(lev, c, True)
        if r.get("status") != "ok":
            raise RuntimeError(f"apalancamiento {c}: {r}")
        st["lev_ok"].append(c)
    mid = float(retry(info.all_mids)[c])
    sz = round_sz_up(max(op_usd(acc["equity"]), 11.0) / mid, c)
    fsz, px, _ = filled(E.market_open(c, True, sz, None, 0.01))
    if fsz <= 0:
        raise RuntimeError(f"entrada {c} sin ejecutar")
    tp = px * (1 + TPM * sg["sig_pct"])
    liq = px * (1 - (1 / LEV - 1 / (2 * MAXLEV[c])))
    lot = {"moneda": c, "senal_t": sg["t"], "entrada_t": int(time.time() * 1000), "entrada": px, "sz": fsz, "sig_pct": sg["sig_pct"],
           "tp": tp, "liq": liq, "vence_t": sg["T"] + 1 + HOLD_MS, "tp_oid": None, "tp_hecho": 0.0}
    st["lots"].append(lot)
    save()
    place_tp(lot)
    log(f"ENTRADA {c} {mx(lot['entrada_t'])} @ {px} sz {fsz} (${fsz*px:.2f}) TP {tp:.6g} (+{(tp/px-1)*100:.2f}%) liq {liq:.6g} "
        f"vence {mx(lot['vence_t'])} abiertas {len(st['lots'])} LIVE")


def place_tp(lot):
    E = exchange()
    c, rem = lot["moneda"], round(lot["sz"] - lot["tp_hecho"], SZD[lot["moneda"]])
    if rem <= 0:
        return
    px = round_px(lot["tp"], c)
    r = E.order(c, False, rem, px, {"limit": {"tif": "Alo"}}, reduce_only=True)
    try:
        _, _, oid = filled(r)
    except RuntimeError:
        r = E.order(c, False, rem, px, {"limit": {"tif": "Gtc"}}, reduce_only=True)
        _, _, oid = filled(r)
    lot["tp_oid"] = oid
    save()


def tp_status(lot):
    """Cantidad llenada del TP y si la orden sigue viva."""
    q = retry(info.query_order_by_oid, ME, lot["tp_oid"])
    o = q.get("order", {})
    status = o.get("status")
    od = o.get("order", {})
    orig, left = float(od.get("origSz", lot["sz"])), float(od.get("sz", 0))
    return status, orig - left if status != "filled" else orig


def finish(lot, motivo, exit_px_time, sz_time):
    tp_sz = lot["tp_hecho"]
    e = lot["entrada"]
    gross = tp_sz * (lot["tp"] - e) + sz_time * ((exit_px_time or e) - e)
    fees = lot["sz"] * e * FEE_T + tp_sz * lot["tp"] * FEE_M + sz_time * (exit_px_time or e) * FEE_T
    pnl = gross - fees
    salida = lot["tp"] if sz_time == 0 else exit_px_time
    tr = {**lot, "salida_t": int(time.time() * 1000), "salida": salida, "motivo": motivo,
          "neto_pct": round(pnl / (lot["sz"] * e) * 100, 3), "pnl_usd": round(pnl, 4)}
    st["trades"].append(tr)
    st["lots"] = [x for x in st["lots"] if x is not lot]
    save()
    log(f"CIERRE {lot['moneda']} entrada {mx(lot['entrada_t'])} @ {e} salida {mx(tr['salida_t'])} @ {salida:.6g} {motivo} "
        f"neto {tr['neto_pct']}% pnl ${pnl:.2f} (comisiones estimadas) TRADE {json.dumps(tr)}")


def close_lot(lot, motivo):
    E = exchange()
    c = lot["moneda"]
    if lot["tp_oid"]:
        try:
            E.cancel(c, lot["tp_oid"])
        except Exception:
            pass
        status, done = tp_status(lot)
        lot["tp_hecho"] = done
    rem = round(lot["sz"] - lot["tp_hecho"], SZD[c])
    px = None
    if rem > 0:
        sz, px, _ = filled(E.market_close(c, rem, None, 0.02))
        if sz + 1e-12 < rem:
            log(f"ERROR cierre parcial {c}: {sz} de {rem}")
    finish(lot, motivo if rem > 0 else "tp", px, rem)


def manage(acc, mids):
    now = int(time.time() * 1000)
    for lot in list(st["lots"]):
        c = lot["moneda"]
        try:
            if CLOSE_ALL:
                close_lot(lot, "manual")
                continue
            if lot["tp_oid"]:
                status, done = tp_status(lot)
                lot["tp_hecho"] = done
                if status == "filled":
                    finish(lot, "tp", None, 0)
                    continue
                if status in ("canceled", "rejected", "marginCanceled", "reduceOnlyCanceled") and now < lot["vence_t"]:
                    log(f"ERROR TP {c} quedó '{status}', se vuelve a poner")
                    place_tp(lot)
            else:
                place_tp(lot)
            m = float(mids.get(c, 0) or 0)
            if m and m <= lot["liq"]:
                close_lot(lot, "liq")
            elif now >= lot["vence_t"]:
                close_lot(lot, "tiempo")
        except Exception as e:
            st["errores"] += 1
            log(f"ERROR gestionando {c}: {e}")


def check_book(acc):
    want = {}
    for lot in st["lots"]:
        want[lot["moneda"]] = want.get(lot["moneda"], 0) + lot["sz"] - lot["tp_hecho"]
    for c in set(want) | {k for k, v in acc["pos"].items() if v}:
        have, w = acc["pos"].get(c, 0.0), want.get(c, 0.0)
        if abs(have - w) > 10 ** -SZD.get(c, 0) * 1.5:
            log(f"ERROR DESCUADRE {c}: bot {w} vs Hyperliquid {have}")


def summary(acc=None):
    tr = st["trades"]
    pnl = sum(t["pnl_usd"] for t in tr)
    gan = sum(1 for t in tr if t["pnl_usd"] > 0)
    base = st["capital_base"]
    days = (time.time() * 1000 - st["fondeada_t"]) / 86400_000 if st["fondeada_t"] else 0
    pm = {}
    for t in tr:
        d = pm.setdefault(t["moneda"], {"ops": 0, "pnl_usd": 0.0})
        d["ops"] += 1
        d["pnl_usd"] = round(d["pnl_usd"] + t["pnl_usd"], 4)
    eq = acc["equity"] if acc else None
    val = acc["valor"] if acc else None
    met = metido() if base else None
    ganancia = round(val - met, 4) if (val is not None and met) else None
    tam = (f"{NOTIONAL_PCT*100:.3f} % de {f'lo metido, fijo con reajuste a ±${LOTE_REAJUSTE:.0f}' if NOTIONAL_BASE == 'metido' else 'la cuenta'} (mín. ${NOTIONAL:.0f})"
           if NOTIONAL_PCT > 0 else f"${NOTIONAL:.0f}")
    return {"estrategia": f"LIVE Bollinger 5m 7 monedas · n{N} σ{K} · TP {TPM}σ · 12 h · {tam} a {LEV}x · máx {MAX_OPEN}",
            "usd_por_operacion": op_usd(eq) if eq is not None else None,
            "lote_base_usd": round(st["lote_base"], 4) if st.get("lote_base") is not None else None,
            "cuenta": ME, "ahora": int(time.time() * 1000), "fondeada_mx": mx(st["fondeada_t"]) if st["fondeada_t"] else None,
            "dias": round(days, 2), "capital_inicial_usd": base,
            "metido_usd": round(met, 4) if met else None, "depositos": depositos_lista(),
            "valor_cuenta_usd": round(val, 4) if val is not None else None,
            "ganancia_usd": ganancia, "ganancia_pct": round(ganancia / met * 100, 3) if ganancia is not None else None,
            "cambio_cuenta_usd": ganancia,
            "pct_dia_cuenta": round(ganancia / met * 100 / days, 3) if (ganancia is not None and days > 0.01) else None,
            "senales": st["senales"], "senales_moneda": st["senales_moneda"], "operaciones": len(tr),
            "aciertos_pct": round(gan / len(tr) * 100, 1) if tr else None,
            "tp": sum(t["motivo"] == "tp" for t in tr), "tiempo": sum(t["motivo"] == "tiempo" for t in tr),
            "liquidaciones": sum(t["motivo"] == "liq" for t in tr), "pnl_cerrado_estimado_usd": round(pnl, 4),
            "pnl_abierto_usd": round(acc["upnl"], 4) if acc else None, "peor_caida_usd": round(st["peor_caida_usd"], 4),
            "abiertas": len(st["lots"]), "max_abiertas": st["max_abiertas"], "omitidas": st["omitidas"], "por_moneda": pm,
            "posiciones": st["lots"], "entradas_activas": ENTRIES and not CLOSE_ALL, "errores": st["errores"]}


LAST = {"s": {}}


class H(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path.startswith("/trades.csv"):
            cols = ["moneda", "entrada_t", "entrada", "sz", "tp", "salida_t", "salida", "motivo", "neto_pct", "pnl_usd"]
            body = ",".join(cols) + "\n" + "".join(",".join(str(t.get(k, "")) for k in cols) + "\n" for t in st["trades"])
            ct = "text/csv"
        else:
            body, ct = json.dumps(LAST["s"], indent=1), "application/json"
        b = body.encode()
        self.send_response(200)
        self.send_header("Content-Type", ct)
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(b)

    def log_message(self, *a):
        pass


threading.Thread(target=lambda: HTTPServer(("0.0.0.0", int(os.environ.get("PORT", "8080"))), H).serve_forever(), daemon=True).start()


# ---------- envío único a otra cuenta (Jose 2026-12-14: "mover los 250 dólares del préstamo" a la cartera de entrar en todas) ----------
ENVIAR_USD = float(os.environ.get("ENVIAR_USD", "0") or 0)
ENVIAR_A = (os.environ.get("ENVIAR_A", "") or "").strip()
ENVIAR_ID = (os.environ.get("ENVIAR_ID", "") or "").strip()
USDC_TOKEN = "USDC:0x6d1e7cde53ba9467b783cb7c530ce054"
_env_aviso = [0]


# RETIRO A LA WALLET (Jose 2026-12-21: "cierralas y libera el capital para los depositos diarios"). Con CLOSE_ALL=1, cuando ya no
# quedan lotes, posiciones ni órdenes, retira TODO el USDC de la cuenta a RETIRAR_A en Arbitrum por el puente oficial de
# Hyperliquid (withdraw3; Hyperliquid cobra $1 fijo y llega en minutos). Ahí el fondeo del worker lo trae a Base cuando el
# depósito del día lo necesite. Una sola vez por RETIRAR_ID: marca el intento antes y solo reintenta si en 10 min el ledger no
# muestra el retiro. Log "RETIRO HECHO".
RETIRAR_A = (os.environ.get("RETIRAR_A", "") or "").strip()
RETIRAR_ID = (os.environ.get("RETIRAR_ID", "") or "").strip()
_ret_aviso = [0]


def retirar_todo(acc):
    if not (RETIRAR_A and RETIRAR_ID):
        return
    R = st.setdefault("retiros", {})
    r = R.get(RETIRAR_ID, {})
    if r.get("hecho") or time.time() - r.get("fallo", 0) < 600:
        return  # tras un rechazo espera 10 min antes de reintentar
    def aviso(m):
        if time.time() - _ret_aviso[0] > 3600:
            _ret_aviso[0] = time.time()
            log(m)
    if not (RETIRAR_A.startswith("0x") and len(RETIRAR_A) == 42):
        return aviso(f"ERROR RETIRO {RETIRAR_ID}: destino inválido {RETIRAR_A}")
    if not CLOSE_ALL:
        return aviso(f"RETIRO {RETIRAR_ID} esperando: pon CLOSE_ALL=1 para cerrar todo primero")
    if r.get("intento"):
        refresh_ledger(force=True)
        hit = [m for m in st.get("ledger", {}).get("movs", []) if m["tipo"] == "withdraw" and m["t"] >= r["intento"] - 60_000]
        if hit:
            R[RETIRAR_ID] = {**r, "hecho": hit[0]["t"], "hash": hit[0]["hash"]}
            save()
            log(f"RETIRO HECHO ${-hit[0]['usd']:.2f} a {RETIRAR_A} en Arbitrum ({RETIRAR_ID}; confirmado en el ledger)")
            return
        if time.time() * 1000 - r["intento"] < 600_000:
            return
    oo = retry(info.post, "/info", {"type": "frontendOpenOrders", "user": ME}) or []
    if st["lots"] or any(abs(v) > 0 for v in acc["pos"].values()) or oo:
        return aviso(f"RETIRO {RETIRAR_ID} esperando: quedan {len(st['lots'])} lotes, posiciones u órdenes abiertas")
    amt = math.floor(acc["equity"] * 100) / 100
    if amt < 5:
        return aviso(f"RETIRO {RETIRAR_ID}: saldo insuficiente (${acc['equity']:.2f})")
    R[RETIRAR_ID] = {"intento": int(time.time() * 1000), "monto": amt, "a": RETIRAR_A}
    save()
    resp = exchange().withdraw_from_bridge(amt, RETIRAR_A)
    if isinstance(resp, dict) and resp.get("status") == "ok":
        R[RETIRAR_ID] = {**R[RETIRAR_ID], "hecho": int(time.time() * 1000)}
        save()
        log(f"RETIRO HECHO ${amt:.2f} a {RETIRAR_A} en Arbitrum ({RETIRAR_ID}; withdraw3, llegan ≈ ${amt - 1:.2f})")
        refresh_ledger(force=True)
    else:
        R[RETIRAR_ID] = {"fallo": time.time()}  # rechazado: no salió nada; reintenta en 10 min
        save()
        log(f"ERROR RETIRO {RETIRAR_ID}: {json.dumps(resp)[:200]}")


def enviar_unico(acc):
    """Manda ENVIAR_USD a ENVIAR_A una sola vez por ENVIAR_ID. Espera a tener margen libre ≥ monto + $20. Nunca dos veces:
    marca el intento antes de enviar y, si un intento quedó sin respuesta, lo da por hecho solo si el ledger trae el envío."""
    if not (ENVIAR_USD > 0 and ENVIAR_A and ENVIAR_ID):
        return
    E = st.setdefault("envios", {})
    r = E.get(ENVIAR_ID, {})
    if r.get("hecho"):
        return
    if not (ENVIAR_A.startswith("0x") and len(ENVIAR_A) == 42) or ENVIAR_A.lower() == ME_L:
        if time.time() - _env_aviso[0] > 3600:
            _env_aviso[0] = time.time()
            log(f"ERROR ENVIO {ENVIAR_ID}: destino inválido {ENVIAR_A}")
        return
    if r.get("intento"):
        refresh_ledger(force=True)
        hit = [m for m in st.get("ledger", {}).get("movs", []) if (m.get("para") or "") == ENVIAR_A.lower() and m["t"] >= r["intento"] - 60_000 and abs(-m["usd"] - ENVIAR_USD) < 0.05]
        if hit:
            E[ENVIAR_ID] = {**r, "hecho": hit[0]["t"], "hash": hit[0]["hash"]}
            save()
            log(f"ENVIO HECHO ${ENVIAR_USD:.2f} a {ENVIAR_A} ({ENVIAR_ID}; confirmado en el ledger)")
            return
        if time.time() * 1000 - r["intento"] < 600_000:
            return  # el ledger puede tardar: espera 10 min antes de reintentar
    if acc["free"] < ENVIAR_USD + 20:
        if time.time() - _env_aviso[0] > 3600:
            _env_aviso[0] = time.time()
            log(f"ENVIO {ENVIAR_ID} esperando margen libre: ${acc['free']:.2f} (hace falta ${ENVIAR_USD + 20:.2f})")
        return
    try:
        dmode = retry(info.post, "/info", {"type": "userAbstraction", "user": ENVIAR_A})
    except Exception:
        dmode = None
    uni = lambda m: m in ("unifiedAccount", "portfolioMargin")
    E[ENVIAR_ID] = {"intento": int(time.time() * 1000), "monto": ENVIAR_USD, "a": ENVIAR_A}
    save()
    amt = round(ENVIAR_USD, 2)
    if uni(acc.get("mode")):
        resp = exchange().send_asset(ENVIAR_A, "spot", "spot" if uni(dmode) else "", USDC_TOKEN, amt)
        how = f"sendAsset spot→{'spot' if uni(dmode) else 'perp'}"
    else:
        resp = exchange().usd_transfer(amt, ENVIAR_A)
        how = "usdSend"
    if isinstance(resp, dict) and resp.get("status") == "ok":
        E[ENVIAR_ID] = {**E[ENVIAR_ID], "hecho": int(time.time() * 1000), "como": how}
        save()
        log(f"ENVIO HECHO ${amt:.2f} a {ENVIAR_A} ({ENVIAR_ID}; {how}; destino {dmode})")
        refresh_ledger(force=True)
    else:
        E.pop(ENVIAR_ID, None)  # rechazado: no salió nada, se reintenta
        save()
        log(f"ERROR ENVIO {ENVIAR_ID}: {json.dumps(resp)[:200]}")

_base_txt = "lo metido (lote fijo)" if NOTIONAL_BASE == "metido" else "la cuenta"
log(f"ARRANQUE live-bb7 cuenta {ME} · ${NOTIONAL}{f' mín · {NOTIONAL_PCT*100:.3f} % de {_base_txt}' if NOTIONAL_PCT > 0 else ''} a {LEV}x · máx {MAX_OPEN} · entradas {'sí' if ENTRIES and not CLOSE_ALL else 'NO'} · lotes guardados {len(st['lots'])}")

last_sum, last_wait = 0, 0
while True:
    try:
        acc = account()
        eq = acc["equity"]
        if st["capital_base"] is None:
            if eq >= 5:
                st["capital_base"], st["fondeada_t"] = round(eq, 4), int(time.time() * 1000)
                save()
                log(f"FONDEADA cuenta {ME} con ${eq:.2f}")
            elif time.time() - last_wait > 3600:
                last_wait = time.time()
                log(f"ESPERANDO FONDOS en {ME} (valor ${eq:.2f}); sin fondos no opera")
        if st["capital_base"]:
            try:
                refresh_ledger()
            except Exception as e:
                st["ledger"]["t_consulta"] = time.time()  # reintenta en el siguiente intervalo, no cada ciclo
                log(f"ERROR ledger: {e}")
            st["pico_usd"] = max(st["pico_usd"] or eq, eq)
            st["peor_caida_usd"] = min(st["peor_caida_usd"], eq - st["pico_usd"])
        if st["capital_base"]:
            try:
                enviar_unico(acc)
            except Exception as e:
                log(f"ERROR ENVIO {ENVIAR_ID}: {e}")
            acc = account()
            eq = acc["equity"]
        mids = retry(info.all_mids)
        manage(acc, mids)
        if st["capital_base"] and CLOSE_ALL and RETIRAR_A:
            try:
                retirar_todo(account())
            except Exception as e:
                log(f"ERROR RETIRO {RETIRAR_ID}: {e}")

        # señales: una vez por vela, ~8 s después del cierre
        now = int(time.time() * 1000)
        for c in COINS:
            if now < st["last_candle"].get(c, 0) + 600_000 + 8_000:
                continue
            cs = candles(c)
            time.sleep(0.5)
            sg = signal(cs)
            if not sg or sg["t"] <= st["last_candle"].get(c, 0):
                continue
            st["last_candle"][c] = sg["t"]
            if not sg["hit"]:
                continue
            st["senales"] += 1
            st["senales_moneda"][c] = st["senales_moneda"].get(c, 0) + 1
            log(f"SENAL {c} vela {mx(sg['t'])} cierre {sg['c']} banda {sg['b']:.6g} media {sg['m']:.6g} sigma% {sg['sig_pct']*100:.3f}")
            late = now - sg["T"]
            why = None
            if late > 240_000:
                why = f"vela vieja ({late/1000:.0f} s tras el cierre)"
            elif CLOSE_ALL or not ENTRIES:
                why = "entradas apagadas"
            elif not st["capital_base"]:
                why = "cuenta sin fondos"
            elif len(st["lots"]) >= MAX_OPEN:
                why = f"{MAX_OPEN} abiertas"
            elif eq < MIN_EQ:
                why = f"valor de la cuenta ${eq:.2f} < ${MIN_EQ:.0f}"
            elif acc["free"] < op_usd(eq) / LEV * 1.2:
                why = f"margen libre ${acc['free']:.2f} insuficiente"
            if why:
                st["omitidas"] += 1
                log(f"OMITIDA {c} vela {mx(sg['t'])}: {why}")
                save()
                continue
            try:
                open_lot(c, sg, acc)
                acc = account()
            except Exception as e:
                st["errores"] += 1
                log(f"ERROR entrada {c}: {e}")
        st["max_abiertas"] = max(st["max_abiertas"], len(st["lots"]))
        save()
        if (st["lots"] or st["capital_base"]) and time.time() - last_sum > 3500:
            check_book(acc)
        LAST["s"] = summary(acc)
        if time.time() - last_sum > 3600:
            last_sum = time.time()
            log("RESUMEN " + json.dumps(LAST["s"], ensure_ascii=False))
        if os.environ.get("TEST_ONCE"):
            break
    except Exception as e:
        st["errores"] += 1
        log(f"ERROR ciclo: {e} {traceback.format_exc()[-400:]}")
        time.sleep(20)
    time.sleep(30)
