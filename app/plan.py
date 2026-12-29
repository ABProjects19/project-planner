"""Placement des blocs d'un template de projet entre la date de début et l'échéance.

Règles :
- les blocs se suivent dans l'ordre du template ; lien avec le précédent : « after » (à la suite, le jour ouvré
  qui suit la fin de tous les blocs précédents), « same_start » (même début que le précédent), « overlap » (à la
  suite, mais il peut remonter sur le précédent si la période est trop courte, jamais avant son début) ;
- un bloc fixe prend sa durée (jours ouvrés, semaines, mois, heures : mêmes règles que endOfDuration dans util.js) ;
- les blocs variables se partagent le temps restant à parts égales (jours ouvrés), chacun au moins à son minimum
  (1 jour ouvré par défaut) ; les jours d'arrondi vont aux premiers ;
- si ça ne tient pas avec les variables à leur minimum, les blocs « overlap » remontent sur leur précédent
  (à parts égales) ; si ça ne tient toujours pas : erreur, rien n'est créé ;
- le premier bloc démarre à la date de début ; s'il reste un trou, le dernier groupe de blocs (le dernier et ceux
  qui partagent son début) est calé pour finir le plus près possible de l'échéance.

Les jours ouvrés excluent les week-ends et les jours fériés français, comme dans util.js.
"""
import datetime as dt

LINKS = ("after", "same_start", "overlap")
MODES = ("fixed", "variable")


class PlanError(Exception):
    pass


# ---------- calendrier (miroir de util.js) ----------

def _easter(y):
    a, b, c = y % 19, y // 100, y % 100
    d, e = b // 4, b % 4
    f = (b + 8) // 25
    g = (b - f + 1) // 3
    h = (19 * a + b - d - g + 15) % 30
    i, k = c // 4, c % 4
    l = (32 + 2 * e + 2 * i - h - k) % 7
    m = (a + 11 * h + 22 * l) // 451
    month = (h + l - 7 * m + 114) // 31
    day = (h + l - 7 * m + 114) % 31 + 1
    return dt.date(y, month, day)


_HOLIDAYS = {}


def holidays(y):
    if y not in _HOLIDAYS:
        e = _easter(y)
        _HOLIDAYS[y] = {
            dt.date(y, 1, 1), e + dt.timedelta(days=1), dt.date(y, 5, 1), dt.date(y, 5, 8), e + dt.timedelta(days=39),
            e + dt.timedelta(days=50), dt.date(y, 7, 14), dt.date(y, 8, 15), dt.date(y, 11, 1), dt.date(y, 11, 11),
            dt.date(y, 12, 25),
        }
    return _HOLIDAYS[y]


def is_workday(d):
    return d.weekday() < 5 and d not in holidays(d.year)


ONE = dt.timedelta(days=1)


def first_workday(d):
    """d s'il est ouvré, sinon le jour ouvré suivant."""
    while not is_workday(d):
        d += ONE
    return d


def next_workday(d):
    """Jour ouvré qui suit d."""
    return first_workday(d + ONE)


def back_workdays(d, n):
    """Recule de n jours ouvrés."""
    while n > 0:
        d -= ONE
        if is_workday(d):
            n -= 1
    return d


def work_days(s, e):
    n, d = 0, s
    while d <= e:
        n += is_workday(d)
        d += ONE
    return n


def _add_months_exact(s, n):
    y, m = divmod(s.month - 1 + n, 12)
    try:
        return dt.date(s.year + y, m + 1, s.day)
    except ValueError:
        return None


def _last_day_of_month(s, n):
    y, m = divmod(s.month - 1 + n + 1, 12)
    return dt.date(s.year + y, m + 1, 1) - ONE


def end_of_duration(s, n, unit):
    """Date de fin (incluse) de n unités à partir de s : même règle que endOfDuration (util.js)."""
    n = max(1, int(n or 1))
    if unit == "weeks":
        return s + dt.timedelta(days=7 * n - 1)
    if unit == "months":
        t = _add_months_exact(s, n)
        return t - ONE if t else _last_day_of_month(s, n)
    if unit == "hours":
        return s
    e, k = s, 1
    while k < n:
        e += ONE
        if is_workday(e):
            k += 1
    return e


# ---------- points de contrôle (miroir de pointDate dans util.js) ----------

POINT_UNITS = ("cal", "days", "weeks", "months")  # jours calendaires, jours ouvrés, semaines, mois


def nearest_workday(d):
    """d s'il est ouvré, sinon le jour ouvré le plus proche ; à égale distance, le suivant."""
    for k in range(0, 60):
        for c in (d + dt.timedelta(days=k), d - dt.timedelta(days=k)):
            if is_workday(c):
                return c
    return d


def point_date(start, n, unit):
    """Date d'un point de contrôle n unités après start (J0 = start), reportée au jour ouvré le plus proche.
    cal : n jours ; days : n jours ouvrés ; weeks : 7n jours ; months : même quantième n mois plus tard
    (31/01 + 1 mois → 28/02, dernier jour du mois)."""
    n = max(0, int(n or 0))
    if unit == "days":
        d, k = start, 0
        while k < n:
            d += ONE
            if is_workday(d):
                k += 1
    elif unit == "weeks":
        d = start + dt.timedelta(days=7 * n)
    elif unit == "months":
        d = _add_months_exact(start, n) or _last_day_of_month(start, n)
    else:
        d = start + dt.timedelta(days=n)
    return nearest_workday(d)


def point_date_iso(start_iso, n, unit):
    return point_date(dt.date.fromisoformat(start_iso), n, unit).isoformat()


def hours_after(st, n):
    h, m = map(int, st.split(":"))
    t = min(h * 60 + m + n * 60, 23 * 60 + 59)
    return f"{t // 60:02d}:{t % 60:02d}"


def fr(d):
    return d.strftime("%d/%m/%Y")


# ---------- répartition des blocs variables ----------

def allocate(total, mins):
    """Partage total jours ouvrés entre les blocs variables : parts égales, chacun au moins à son minimum,
    le reste de la division aux premiers. Suppose total >= sum(mins)."""
    share = [None] * len(mins)
    free = list(range(len(mins)))
    rem = total
    while free:
        base, extra = divmod(rem, len(free))
        want = {i: base + (1 if k < extra else 0) for k, i in enumerate(free)}
        low = [i for i in free if mins[i] > want[i]]
        if not low:
            for i in free:
                share[i] = want[i]
            break
        for i in low:
            share[i] = mins[i]
            rem -= mins[i]
            free.remove(i)
    return share


# ---------- calcul ----------

def _span(item, s, days):
    """Fin d'un bloc qui démarre en s : durée fixe, ou days jours ouvrés pour un bloc variable."""
    if item["mode"] == "variable":
        return end_of_duration(s, days, "days")
    return end_of_duration(s, item["duration"], item["duration_unit"])


def _chain(items, s0, shares, ovs):
    """Dates (début, fin) de chaque bloc, dans l'ordre du template."""
    out, latest = [], None
    for i, it in enumerate(items):
        if i == 0:
            s = s0
        elif it["link"] == "same_start":
            s = out[i - 1][0]
        else:
            s = next_workday(latest)
            if ovs[i]:
                s = max(out[i - 1][0], back_workdays(s, ovs[i]))
        e = _span(it, s, shares[i])
        out.append((s, e))
        latest = e if latest is None else max(latest, e)
    return out


def _end(dates):
    return max(e for _, e in dates)


def compute(items, types, start, deadline):
    """Place les blocs du template. items : dicts (type_id, title, mode, duration, duration_unit, min_days, link)
    dans l'ordre ; types : {id: {timed, ...}} ; start / deadline : 'YYYY-MM-DD'.
    Renvoie {"blocks": [...], "notes": [...]} ou lève PlanError avec un message pour l'utilisateur."""
    if not items:
        raise PlanError("Le template ne contient aucun bloc.")
    S, D = dt.date.fromisoformat(start), dt.date.fromisoformat(deadline)
    if D < S:
        raise PlanError("L'échéance doit être après la date de début.")
    s0 = first_workday(S)
    if s0 > D:
        raise PlanError("Il n'y a aucun jour ouvré entre la date de début et l'échéance.")
    n = len(items)
    var = [i for i, it in enumerate(items) if it["mode"] == "variable"]
    mins = [max(1, int(items[i].get("min_days") or 1)) for i in var]

    def shares_for(total):
        sh = [0] * n
        for i, d in zip(var, allocate(total, mins) if var else []):
            sh[i] = d
        return sh

    no_ov = [0] * n
    t_min = sum(mins)
    shares = shares_for(t_min)
    ovs = no_ov
    dates = _chain(items, s0, shares, ovs)
    if _end(dates) > D:
        # Trop court, même avec les blocs variables à leur minimum : les blocs « chevauchement permis »
        # remontent sur leur précédent, à parts égales, juste assez pour finir à l'échéance.
        ov_items = [i for i in range(1, n) if items[i]["link"] == "overlap"]
        best = dates
        if ov_items:
            budget = work_days(s0, _end(dates)) * len(ov_items)  # au-delà, plus rien ne peut remonter
            for u in range(1, budget + 1):
                q, r = divmod(u, len(ov_items))
                trial = [0] * n
                for k, i in enumerate(ov_items):
                    trial[i] = q + (1 if k < r else 0)
                d2 = _chain(items, s0, shares, trial)
                if _end(d2) < _end(best):
                    best = d2
                if _end(d2) <= D:
                    ovs, dates = trial, d2
                    break
                if all(d2[i][0] == d2[i - 1][0] for i in ov_items):
                    break  # tous les chevauchements sont au maximum
        if _end(dates) > D:
            missing = work_days(D + ONE, _end(best))
            what = "même avec les blocs variables à leur minimum" if var else "avec les durées fixes"
            what += " et les chevauchements permis" if ov_items else ""
            raise PlanError(f"Le template ne tient pas entre le {fr(S)} et le {fr(D)} : il dépasse l'échéance de "
                            f"{missing} jour{'s' if missing > 1 else ''} ouvré{'s' if missing > 1 else ''}, {what}. "
                            f"Allonge la période, raccourcis des blocs fixes ou autorise des chevauchements.")
    elif var:
        # La plus grande répartition qui tient avant l'échéance.
        limit = t_min + work_days(s0, D)
        total = t_min
        while total < limit:
            d2 = _chain(items, s0, shares_for(total + 1), ovs)
            if _end(d2) > D:
                break
            total += 1
            dates = d2
        shares = shares_for(total)
        # Jours d'arrondi : un jour de plus à chaque bloc variable qui peut le prendre sans dépasser l'échéance
        # (du premier au dernier). Un jour de plus tôt dans la chaîne peut décaler un bloc en mois au-delà d'un week-end.
        grew = True
        while grew:
            grew = False
            for i in var:
                trial = shares[:]
                trial[i] += 1
                d2 = _chain(items, s0, trial, ovs)
                if _end(d2) <= D:
                    shares, dates, grew = trial, d2, True

    # Trou restant (pas de bloc variable, ou arrondi) : le dernier groupe (le dernier bloc et ceux qui partagent
    # son début) est calé sur l'échéance. Le premier bloc reste à la date de début.
    g = n - 1
    while g > 0 and items[g]["link"] == "same_start":
        g -= 1
    if g > 0 and _end(dates) < D:
        def group_from(s):
            return [(s, _span(items[i], s, shares[i])) for i in range(g, n)]
        s = dates[g][0]
        while True:
            nxt = next_workday(s)
            grp = group_from(nxt)
            if _end(grp) > D:
                break
            s = nxt
        dates = dates[:g] + group_from(s)

    blocks, notes = [], []
    for i, (it, (s, e)) in enumerate(zip(items, dates)):
        unit = it["duration_unit"] if it["mode"] == "fixed" else "days"
        n_ = it["duration"] if it["mode"] == "fixed" else shares[i]
        timed = it["mode"] == "fixed" and (unit == "hours" or bool(types.get(it["type_id"], {}).get("timed")))
        st = "09:00" if timed else None
        et = hours_after("09:00", n_ if unit == "hours" else 1) if timed else None
        overlap = 0
        if i > 0 and it["link"] != "same_start":
            prev_end = max(e2 for _, e2 in dates[:i])
            if s <= prev_end:
                overlap = work_days(s, prev_end)
        blocks.append({
            "title": it["title"], "type_id": it["type_id"], "mode": it["mode"], "link": it["link"],
            "start_date": s.isoformat(), "end_date": e.isoformat(), "start_time": st, "end_time": et,
            "work_days": work_days(s, e), "overlap": overlap,
        })
        if overlap:
            notes.append(f"« {it['title']} » chevauche le bloc précédent de {overlap} jour{'s' if overlap > 1 else ''} ouvré{'s' if overlap > 1 else ''}.")
    if g > 0:
        gap = work_days(next_workday(max(e for _, e in dates[:g])), dates[g][0] - ONE)
        if gap > 0:
            notes.append(f"Le dernier bloc est calé sur l'échéance : {gap} jour{'s' if gap > 1 else ''} ouvré{'s' if gap > 1 else ''} libre{'s' if gap > 1 else ''} avant lui.")
    return {"blocks": blocks, "notes": notes}
