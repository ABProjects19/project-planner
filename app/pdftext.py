"""Texte d'un PDF, bibliothèque standard uniquement (V12, pour la recherche plein texte).

Ce que ce lecteur sait faire :
- structure : objets indirects, table xref classique, xref streams et object streams (/ObjStm), mises à jour
  incrémentales (/Prev) ; si la table est absente ou fausse (fichier tronqué), les objets sont retrouvés en
  parcourant le fichier ;
- filtres : FlateDecode (avec prédicteurs PNG), ASCIIHexDecode, ASCII85Decode. Tout autre filtre (DCT, JBIG2...) :
  flux ignoré ;
- pages : arbre /Pages, /Contents simple ou tableau, ressources héritées, XObjects de formulaire (Do) ;
- texte : Tj, TJ, ' et ", avec espaces et retours à la ligne déduits des positions (Td, TD, T*, Tm, cm, décalages
  TJ) et des largeurs des caractères ;
- encodage : CMap /ToUnicode (bfchar, bfrange, codes de 1 ou 2 octets, polices Type0 Identity-H), sinon
  WinAnsiEncoding, MacRomanEncoding ou StandardEncoding, avec /Differences (noms de glyphes).

Ce qu'il ne fait pas : PDF chiffrés (renvoie ''), PDF scannés (images seules, pas d'OCR : ''), écriture verticale,
ordre de lecture des mises en page complexes (colonnes, tableaux : texte dans l'ordre du flux), polices sans
/ToUnicode à encodage propre (le texte peut sortir faux).

`pdf_text()` ne lève jamais d'exception : un fichier abîmé ou tronqué donne ce qui a pu être lu, ou ''. Des limites
(taille du fichier, décompression, pages, temps) protègent le serveur, qui tient le verrou de la base pendant
l'extraction.
"""
import base64
import math
import os
import re
import time
import unicodedata
import zlib

MAX_FILE = 100 * 1024 * 1024        # fichier plus gros : non lu (cherché par son nom seulement)
MAX_STREAM = 20 * 1024 * 1024       # taille décompressée maximale d'un flux (bombes de décompression)
MAX_INFLATE = 200 * 1024 * 1024     # total décompressé pour un fichier
MAX_PAGES = 2000
TIME_BUDGET = 5.0                   # secondes par fichier ; au-delà, on garde le texte déjà lu
MAX_DEPTH = 60                      # imbrication des tableaux et dictionnaires
MAX_FORM_DEPTH = 8                  # formulaires (XObjects) imbriqués


class _Stop(Exception):
    """Budget de temps épuisé ou texte assez long : on rend ce qui a été lu."""


class _Bad(Exception):
    """Syntaxe illisible à cet endroit."""


# ---------- objets ----------

class Name(str):
    pass


class Op(str):
    """Mot-clé (opérateur d'un flux de contenu, ou mot réservé comme stream / endobj)."""


class Ref(tuple):
    @property
    def num(self):
        return self[0]


class Stream:
    __slots__ = ("dict", "raw")

    def __init__(self, d, raw):
        self.dict, self.raw = d, raw


WS = b"\x00\t\n\x0c\r "
DELIM = b"()<>[]{}/%"
_RE_WS = re.compile(rb"(?:[\x00\t\n\x0c\r ]+|%[^\r\n]*)*")
_RE_NAME = re.compile(rb"/([^\x00\t\n\x0c\r ()<>\[\]{}/%]*)")
_RE_NUM = re.compile(rb"[+-]?(?:\d+\.?\d*|\.\d+)")
_RE_KW = re.compile(rb"[^\x00\t\n\x0c\r ()<>\[\]{}/%]+")
_RE_REF = re.compile(rb"[\x00\t\n\x0c\r ]+(\d+)[\x00\t\n\x0c\r ]+R(?![^\x00\t\n\x0c\r ()<>\[\]{}/%])")
_RE_HEX = re.compile(rb"<([0-9A-Fa-f\x00\t\n\x0c\r ]*)>")
_RE_STR = re.compile(rb"[()\\]")
_RE_OBJ = re.compile(rb"[\x00\t\n\x0c\r ]*(\d+)[\x00\t\n\x0c\r ]+(\d+)[\x00\t\n\x0c\r ]+obj(?![^\x00\t\n\x0c\r ()<>\[\]{}/%])")
_ESC = {ord("n"): b"\n", ord("r"): b"\r", ord("t"): b"\t", ord("b"): b"\b", ord("f"): b"\f",
        ord("("): b"(", ord(")"): b")", ord("\\"): b"\\"}


def _name(raw):
    if b"#" in raw:
        raw = re.sub(rb"#([0-9A-Fa-f]{2})", lambda m: bytes([int(m.group(1), 16)]), raw)
    return Name(raw.decode("latin-1"))


class Lexer:
    """Lit des objets PDF dans `data` à partir de `pos`. Lève _Bad (ou IndexError) sur une syntaxe illisible."""

    def __init__(self, data, pos=0, refs=True):
        self.data, self.pos, self.refs = data, pos, refs

    def skip(self):
        self.pos = _RE_WS.match(self.data, self.pos).end()

    def at_end(self):
        self.skip()
        return self.pos >= len(self.data)

    def read(self, depth=0):
        """Objet suivant (ou Op pour un mot-clé). None à la fin des données... et pour `null` : voir `END`."""
        if depth > MAX_DEPTH:
            raise _Bad("imbrication")
        self.skip()
        d, p = self.data, self.pos
        if p >= len(d):
            raise _Bad("fin")
        c = d[p]
        if c == 0x2F:  # /
            m = _RE_NAME.match(d, p)
            self.pos = m.end()
            return _name(m.group(1))
        if c == 0x28:  # (
            return self._literal()
        if c == 0x3C:  # <
            if d[p + 1:p + 2] == b"<":
                self.pos = p + 2
                out = {}
                while True:
                    self.skip()
                    if d[self.pos:self.pos + 2] == b">>":
                        self.pos += 2
                        return out
                    if self.pos >= len(d):
                        raise _Bad("dictionnaire")
                    k = self.read(depth + 1)
                    if not isinstance(k, Name):
                        if isinstance(k, Op) and k == ">":
                            continue
                        raise _Bad("clé")
                    self.skip()
                    if d[self.pos:self.pos + 2] == b">>":
                        out[str(k)] = None
                        continue
                    out[str(k)] = self.read(depth + 1)
            m = _RE_HEX.match(d, p)
            if not m:
                raise _Bad("hexa")
            self.pos = m.end()
            h = re.sub(rb"[^0-9A-Fa-f]", b"", m.group(1))
            if len(h) % 2:
                h += b"0"
            return bytes.fromhex(h.decode())
        if c == 0x5B:  # [
            self.pos = p + 1
            out = []
            while True:
                self.skip()
                if self.pos >= len(d):
                    raise _Bad("tableau")
                if d[self.pos] == 0x5D:
                    self.pos += 1
                    return out
                out.append(self.read(depth + 1))
        if c in b"+-.0123456789":
            m = _RE_NUM.match(d, p)
            if not m:
                self.pos = p + 1
                return Op(chr(c))
            self.pos = m.end()
            t = m.group()
            if b"." in t:
                try:
                    return float(t)
                except ValueError:
                    return 0.0
            n = int(t)
            if self.refs and t.isdigit():
                r = _RE_REF.match(d, self.pos)
                if r:
                    self.pos = r.end()
                    return Ref((n, int(r.group(1))))
            return n
        m = _RE_KW.match(d, p)
        if not m:  # délimiteur isolé : ) ] > { }
            self.pos = p + 1
            return Op(chr(c))
        self.pos = m.end()
        w = m.group()
        if w == b"true":
            return True
        if w == b"false":
            return False
        if w == b"null":
            return None
        return Op(w.decode("latin-1"))

    def _literal(self):
        d, p = self.data, self.pos + 1
        out, depth, start = bytearray(), 1, p
        while True:
            m = _RE_STR.search(d, p)
            if not m:  # chaîne non fermée (fichier tronqué)
                out += d[start:]
                self.pos = len(d)
                return bytes(out)
            i = m.start()
            out += d[start:i]
            ch = d[i]
            if ch == 0x5C:  # \
                nx = d[i + 1:i + 2]
                if not nx:
                    self.pos = len(d)
                    return bytes(out)
                n = nx[0]
                if n in _ESC:
                    out += _ESC[n]
                    p = i + 2
                elif 0x30 <= n <= 0x37:
                    j = i + 1
                    while j < i + 4 and j < len(d) and 0x30 <= d[j] <= 0x37:
                        j += 1
                    out.append(int(d[i + 1:j], 8) & 0xFF)
                    p = j
                elif n == 0x0D:  # fin de ligne échappée
                    p = i + 3 if d[i + 2:i + 3] == b"\n" else i + 2
                elif n == 0x0A:
                    p = i + 2
                else:
                    out.append(n)
                    p = i + 2
            elif ch == 0x28:
                depth += 1
                out.append(ch)
                p = i + 1
            else:
                depth -= 1
                if depth == 0:
                    self.pos = i + 1
                    return bytes(out)
                out.append(ch)
                p = i + 1
            start = p


# ---------- filtres ----------

class Budget:
    def __init__(self, seconds):
        self.deadline = time.monotonic() + seconds
        self.inflated = 0

    def check(self):
        if time.monotonic() > self.deadline:
            raise _Stop()


def _inflate(data, budget):
    """zlib borné : au plus MAX_STREAM octets par flux, MAX_INFLATE au total. Un flux abîmé rend ce qui a été lu."""
    limit = min(MAX_STREAM, MAX_INFLATE - budget.inflated)
    if limit <= 0:
        return b""
    d = zlib.decompressobj()
    out, total = [], 0
    for i in range(0, len(data), 1 << 16):
        buf = data[i:i + (1 << 16)]
        while buf:
            try:
                piece = d.decompress(buf, limit - total)
            except zlib.error:
                budget.inflated += total
                return b"".join(out)
            out.append(piece)
            total += len(piece)
            if total >= limit or d.eof:
                budget.inflated += total
                return b"".join(out)
            buf = d.unconsumed_tail
        budget.check()
    try:
        piece = d.flush()[:limit - total]
        out.append(piece)
        total += len(piece)
    except zlib.error:
        pass
    budget.inflated += total
    return b"".join(out)


def _unpredict(data, parms):
    pred = parms.get("Predictor", 1) if isinstance(parms, dict) else 1
    if not isinstance(pred, int) or pred < 10:
        return data  # 1 : rien ; 2 (TIFF) : rare pour du texte, laissé tel quel
    cols = parms.get("Columns", 1)
    colors = parms.get("Colors", 1)
    bpc = parms.get("BitsPerComponent", 8)
    if not all(isinstance(x, int) and 0 < x < 1 << 16 for x in (cols, colors, bpc)):
        return data
    bpp = max(1, colors * bpc // 8)
    row = (cols * colors * bpc + 7) // 8
    out, prev = bytearray(), bytearray(row)
    for i in range(0, len(data) - row, row + 1):
        ft, cur = data[i], bytearray(data[i + 1:i + 1 + row])
        if ft == 1:
            for j in range(bpp, row):
                cur[j] = (cur[j] + cur[j - bpp]) & 0xFF
        elif ft == 2:
            for j in range(row):
                cur[j] = (cur[j] + prev[j]) & 0xFF
        elif ft == 3:
            for j in range(row):
                left = cur[j - bpp] if j >= bpp else 0
                cur[j] = (cur[j] + ((left + prev[j]) >> 1)) & 0xFF
        elif ft == 4:
            for j in range(row):
                a = cur[j - bpp] if j >= bpp else 0
                b, c = prev[j], prev[j - bpp] if j >= bpp else 0
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                cur[j] = (cur[j] + (a if pa <= pb and pa <= pc else b if pb <= pc else c)) & 0xFF
        out += cur
        prev = cur
    return bytes(out)


def _ahx(data):
    data = data.split(b">", 1)[0]
    h = re.sub(rb"[^0-9A-Fa-f]", b"", data)
    if len(h) % 2:
        h += b"0"
    return bytes.fromhex(h.decode())


def _a85(data):
    data = re.sub(rb"[\x00\t\n\x0c\r ]", b"", data)
    if data.startswith(b"<~"):
        data = data[2:]
    data = data.split(b"~>", 1)[0]
    try:
        return base64.a85decode(data)
    except ValueError:  # dernier groupe abîmé : on décode ce qui précède
        cut = len(data.replace(b"z", b"!!!!!")) // 5 * 5
        try:
            return base64.a85decode(data.replace(b"z", b"!!!!!")[:cut])
        except ValueError:
            return b""


def decode_stream(doc, st):
    """Données décodées d'un flux, ou None si un filtre n'est pas géré (images DCT, JBIG2...)."""
    filters = doc.resolve(st.dict.get("Filter"))
    parms = doc.resolve(st.dict.get("DecodeParms", st.dict.get("DP")))
    if filters is None:
        filters = []
    elif not isinstance(filters, list):
        filters, parms = [filters], [parms]
    if not isinstance(parms, list):
        parms = [parms] * len(filters)
    data = st.raw
    for i, f in enumerate(filters):
        f = doc.resolve(f)
        p = doc.resolve(parms[i]) if i < len(parms) else None
        if f in ("FlateDecode", "Fl"):
            data = _unpredict(_inflate(data, doc.budget), p or {})
        elif f in ("ASCIIHexDecode", "AHx"):
            data = _ahx(data)
        elif f in ("ASCII85Decode", "A85"):
            data = _a85(data)
        else:
            return None
        if len(data) > MAX_STREAM:
            data = data[:MAX_STREAM]
    return data


# ---------- document ----------

class Doc:
    def __init__(self, data, budget):
        self.data, self.budget = data, budget
        self.xref = {}          # num -> offset (int) ou (num du flux d'objets, index)
        self.trailers = []
        self.cache = {}
        self.objstm = {}
        self._scan = None
        self._load_xref()

    # --- table des objets ---
    def _load_xref(self):
        d = self.data
        i = d.rfind(b"startxref")
        if i < 0:
            return
        m = re.match(rb"startxref[\x00\t\n\x0c\r ]+(\d+)", d[i:i + 40])
        pos = int(m.group(1)) if m else None
        seen = set()
        while isinstance(pos, int) and 0 <= pos < len(d) and pos not in seen and len(seen) < 64:
            seen.add(pos)
            try:
                trailer = self._read_xref_at(pos)
            except (_Bad, ValueError, IndexError, TypeError, KeyError):
                break
            if not isinstance(trailer, dict):
                break
            self.trailers.append(trailer)
            stm = trailer.get("XRefStm")  # fichier hybride
            if isinstance(stm, int) and stm not in seen:
                seen.add(stm)
                try:
                    self._read_xref_at(stm)
                except (_Bad, ValueError, IndexError, TypeError, KeyError):
                    pass
            pos = trailer.get("Prev")

    def _read_xref_at(self, pos):
        d = self.data
        lx = Lexer(d, pos)
        lx.skip()
        if d[lx.pos:lx.pos + 4] == b"xref":
            end = d.find(b"trailer", lx.pos)
            if end < 0:
                raise _Bad("trailer")
            toks = re.findall(rb"\d+|[nf]", d[lx.pos + 4:end])
            k = 0
            while k + 1 < len(toks):
                start, count = int(toks[k]), int(toks[k + 1])
                k += 2
                for j in range(count):
                    if k + 2 >= len(toks):
                        break
                    off, typ = int(toks[k]), toks[k + 2]
                    k += 3
                    if typ == b"n" and start + j not in self.xref:
                        self.xref[start + j] = off
            lx.pos = end + 7
            return lx.read()
        # xref stream : « n g obj << /Type /XRef ... >> stream »
        obj = self._parse_indirect(pos)
        if not isinstance(obj, Stream):
            raise _Bad("xref")
        dic = obj.dict
        w = dic.get("W")
        data = decode_stream(self, obj)
        if not isinstance(w, list) or len(w) != 3 or data is None or not all(isinstance(x, int) and 0 <= x <= 8 for x in w):
            return dic
        index = dic.get("Index") or [0, dic.get("Size", 0)]
        rowlen = sum(w)
        if rowlen == 0:
            return dic
        p = 0
        for s in range(0, len(index) - 1, 2):
            start, count = index[s], index[s + 1]
            if not (isinstance(start, int) and isinstance(count, int)):
                break
            for j in range(count):
                if p + rowlen > len(data):
                    return dic
                f = [int.from_bytes(data[p + sum(w[:k]):p + sum(w[:k + 1])], "big") for k in range(3)]
                p += rowlen
                typ = f[0] if w[0] else 1
                num = start + j
                if num in self.xref:
                    continue
                if typ == 1:
                    self.xref[num] = f[1]
                elif typ == 2:
                    self.xref[num] = (f[1], f[2])
        return dic

    def _parse_indirect(self, pos, want=None):
        m = _RE_OBJ.match(self.data, pos)
        if not m or (want is not None and int(m.group(1)) != want):
            raise _Bad("objet")
        lx = Lexer(self.data, m.end())
        obj = lx.read()
        if isinstance(obj, dict):
            lx.skip()
            if self.data[lx.pos:lx.pos + 6] == b"stream":
                return Stream(obj, self._stream_data(obj, lx.pos + 6))
        return obj

    def _stream_data(self, dic, p):
        d = self.data
        if d[p:p + 2] == b"\r\n":
            p += 2
        elif d[p:p + 1] in (b"\n", b"\r"):
            p += 1
        n = dic.get("Length")
        if isinstance(n, Ref):
            n = self.get(n.num)
        if isinstance(n, int) and 0 <= n <= len(d) - p:
            after = _RE_WS.match(d, p + n).end()
            if d[after:after + 9] == b"endstream":
                return d[p:p + n]
        e = d.find(b"endstream", p)
        if e < 0:
            return d[p:]  # tronqué
        q = e
        if d[q - 2:q] == b"\r\n":
            q -= 2
        elif d[q - 1:q] in (b"\n", b"\r"):
            q -= 1
        return d[p:max(p, q)]

    def scan(self):
        """Objets retrouvés en parcourant le fichier (table absente ou fausse) : le dernier gagne."""
        if self._scan is None:
            self._scan = {}
            for m in re.finditer(rb"(?<![0-9])(\d{1,10})[\x00\t\n\x0c\r ]+(\d{1,5})[\x00\t\n\x0c\r ]+obj(?![^\x00\t\n\x0c\r ()<>\[\]{}/%])", self.data):
                self._scan[int(m.group(1))] = m.start()
        return self._scan

    def get(self, num):
        if num in self.cache:
            return self.cache[num]
        self.budget.check()
        self.cache[num] = None  # garde contre les boucles
        obj = None
        loc = self.xref.get(num)
        try:
            if isinstance(loc, tuple):
                obj = self._from_objstm(loc[0], loc[1], num)
            elif isinstance(loc, int):
                obj = self._parse_indirect(loc, want=num)
            else:
                raise _Bad("absent")
        except (_Bad, ValueError, IndexError, TypeError, KeyError, RecursionError):
            off = self.scan().get(num)
            if off is not None:
                try:
                    obj = self._parse_indirect(off, want=num)
                except (_Bad, ValueError, IndexError, TypeError, KeyError, RecursionError):
                    obj = None
        self.cache[num] = obj
        return obj

    def _from_objstm(self, stm_num, idx, num):
        if stm_num not in self.objstm:
            self.objstm[stm_num] = None
            st = self.get(stm_num)
            if isinstance(st, Stream):
                data = decode_stream(self, st)
                n, first = st.dict.get("N"), st.dict.get("First")
                if data is not None and isinstance(n, int) and isinstance(first, int):
                    nums = re.findall(rb"\d+", data[:first])
                    pairs = {}
                    for k in range(0, min(len(nums) - 1, 2 * n), 2):
                        pairs[int(nums[k])] = first + int(nums[k + 1])
                    self.objstm[stm_num] = (data, pairs)
        entry = self.objstm.get(stm_num)
        if not entry or num not in entry[1]:
            raise _Bad("flux d'objets")
        return Lexer(entry[0], entry[1][num]).read()

    def resolve(self, x, hops=0):
        while isinstance(x, Ref) and hops < 16:
            x = self.get(x.num)
            hops += 1
        return None if isinstance(x, Ref) else x

    def rdict(self, x):
        x = self.resolve(x)
        if isinstance(x, Stream):
            return x.dict
        return x if isinstance(x, dict) else {}

    # --- catalogue et pages ---
    def encrypted(self):
        if any("Encrypt" in t for t in self.trailers if isinstance(t, dict)):
            return True
        if not self.trailers:  # pas de table lisible (fichier tronqué) : dictionnaires de fin de fichier et xref streams
            for m in re.finditer(rb"trailer[\x00\t\n\x0c\r ]*<<", self.data):
                if re.search(rb"/Encrypt(?![A-Za-z])", self.data[m.end():m.end() + 4096].split(b"startxref", 1)[0]):
                    return True
            for off in self.scan().values():
                head = self.data[off:off + 4096].split(b"stream", 1)[0]
                if b"/XRef" in head and re.search(rb"/Encrypt(?![A-Za-z])", head):
                    return True
        return False

    def root(self):
        for t in self.trailers:
            r = self.rdict(t.get("Root"))
            if r:
                return r
        for num in sorted(self.scan()):  # sans table : chercher le catalogue
            head = self.data[self.scan()[num]:self.scan()[num] + 512]
            if b"/Catalog" in head:
                r = self.rdict(Ref((num, 0)))
                if r.get("Type") == "Catalog":
                    return r
        return {}

    def pages(self):
        """(dictionnaire de page, ressources héritées), dans l'ordre, MAX_PAGES au plus."""
        out, seen = [], set()

        def walk(node, inherited, depth):
            if len(out) >= MAX_PAGES or depth > 64:
                return
            ref = node
            node = self.rdict(node)
            key = ref.num if isinstance(ref, Ref) else id(node)
            if not node or key in seen:
                return
            seen.add(key)
            res = node.get("Resources", inherited)
            kids = self.resolve(node.get("Kids"))
            if node.get("Type") == "Pages" or (isinstance(kids, list) and node.get("Type") != "Page"):
                for k in kids if isinstance(kids, list) else []:
                    walk(k, res, depth + 1)
            else:
                out.append((node, res))

        walk(self.root().get("Pages"), None, 0)
        if not out:  # arbre des pages illisible : toutes les pages trouvées dans le fichier, dans l'ordre des numéros
            for num in sorted(self.scan()):
                if len(out) >= MAX_PAGES:
                    break
                off = self.scan()[num]
                if not re.search(rb"/Type[\x00\t\n\x0c\r ]*/Page(?![s\w])", self.data[off:off + 4096]):
                    continue
                d = self.rdict(Ref((num, 0)))
                if d.get("Type") == "Page":
                    out.append((d, d.get("Resources")))
        return out


# ---------- polices et encodages ----------

def _table(codec):
    out = []
    for i in range(256):
        try:
            out.append(bytes([i]).decode(codec))
        except UnicodeDecodeError:
            out.append("")
    return out


WIN_ANSI = _table("cp1252")
MAC_ROMAN = _table("mac_roman")
# StandardEncoding (Adobe) : ASCII, sauf les apostrophes, et une moitié haute propre
STANDARD = [chr(i) if 32 <= i < 127 else "" for i in range(256)]
STANDARD[0x27], STANDARD[0x60] = "’", "‘"
for _k, _v in {0xA1: "¡", 0xA2: "¢", 0xA3: "£", 0xA4: "⁄", 0xA5: "¥", 0xA6: "ƒ", 0xA7: "§", 0xA8: "¤", 0xA9: "'",
               0xAA: "“", 0xAB: "«", 0xAC: "‹", 0xAD: "›", 0xAE: "fi", 0xAF: "fl", 0xB1: "–", 0xB2: "†", 0xB3: "‡",
               0xB4: "·", 0xB6: "¶", 0xB7: "•", 0xB8: "‚", 0xB9: "„", 0xBA: "”", 0xBB: "»", 0xBC: "…", 0xBD: "‰",
               0xBF: "¿", 0xC1: "`", 0xC2: "´", 0xC3: "ˆ", 0xC4: "˜", 0xC5: "¯", 0xC6: "˘", 0xC7: "˙", 0xC8: "¨",
               0xCA: "˚", 0xCB: "¸", 0xCD: "˝", 0xCE: "˛", 0xCF: "ˇ", 0xD0: "—", 0xE1: "Æ", 0xE3: "ª", 0xE8: "Ł",
               0xE9: "Ø", 0xEA: "Œ", 0xEB: "º", 0xF1: "æ", 0xF5: "ı", 0xF8: "ł", 0xF9: "ø", 0xFA: "œ", 0xFB: "ß"}.items():
    STANDARD[_k] = _v
ENCODINGS = {"WinAnsiEncoding": WIN_ANSI, "MacRomanEncoding": MAC_ROMAN, "StandardEncoding": STANDARD,
             "PDFDocEncoding": WIN_ANSI}

# noms de glyphes (/Differences) : lettres accentuées déduites des noms Unicode, le reste à la main
_ACCENTS = {"ACUTE": "acute", "GRAVE": "grave", "CIRCUMFLEX": "circumflex", "DIAERESIS": "dieresis", "TILDE": "tilde",
            "CEDILLA": "cedilla", "RING ABOVE": "ring", "CARON": "caron", "STROKE": "slash", "MACRON": "macron",
            "BREVE": "breve", "OGONEK": "ogonek", "DOT ABOVE": "dotaccent", "DOUBLE ACUTE": "hungarumlaut"}
GLYPHS = {
    "space": " ", "exclam": "!", "quotedbl": '"', "numbersign": "#", "dollar": "$", "percent": "%", "ampersand": "&",
    "quotesingle": "'", "parenleft": "(", "parenright": ")", "asterisk": "*", "plus": "+", "comma": ",",
    "hyphen": "-", "period": ".", "slash": "/", "colon": ":", "semicolon": ";", "less": "<", "equal": "=",
    "greater": ">", "question": "?", "at": "@", "bracketleft": "[", "backslash": "\\", "bracketright": "]",
    "asciicircum": "^", "underscore": "_", "grave": "`", "braceleft": "{", "bar": "|", "braceright": "}",
    "asciitilde": "~", "quoteright": "’", "quoteleft": "‘", "quotedblleft": "“", "quotedblright": "”",
    "quotesinglbase": "‚", "quotedblbase": "„", "endash": "–", "emdash": "—", "bullet": "•", "ellipsis": "…",
    "degree": "°", "guillemotleft": "«", "guillemotright": "»", "guilsinglleft": "‹", "guilsinglright": "›",
    "oe": "œ", "OE": "Œ", "ae": "æ", "AE": "Æ", "germandbls": "ß", "fi": "fi", "fl": "fl", "ff": "ff", "ffi": "ffi",
    "ffl": "ffl", "Euro": "€", "euro": "€", "trademark": "™", "copyright": "©", "registered": "®", "section": "§",
    "paragraph": "¶", "mu": "µ", "plusminus": "±", "multiply": "×", "divide": "÷", "periodcentered": "·",
    "nbspace": " ", "nonbreakingspace": " ", "dagger": "†", "daggerdbl": "‡", "perthousand": "‰",
    "florin": "ƒ", "minus": "−", "ordfeminine": "ª", "ordmasculine": "º", "cent": "¢", "sterling": "£", "yen": "¥",
    "currency": "¤", "brokenbar": "¦", "onesuperior": "¹", "twosuperior": "²", "threesuperior": "³",
    "onequarter": "¼", "onehalf": "½", "threequarters": "¾", "questiondown": "¿", "exclamdown": "¡",
    "logicalnot": "¬", "sfthyphen": "­", "softhyphen": "­", "eth": "ð", "Eth": "Ð", "thorn": "þ",
    "Thorn": "Þ", "dotlessi": "ı", "Lslash": "Ł", "lslash": "ł", "Oslash": "Ø", "oslash": "ø", "dieresis": "¨",
    "acute": "´", "circumflex": "ˆ", "tilde": "˜", "macron": "¯", "cedilla": "¸", "ring": "˚", "caron": "ˇ",
    "fraction": "⁄", "zero": "0", "one": "1", "two": "2", "three": "3", "four": "4", "five": "5", "six": "6",
    "seven": "7", "eight": "8", "nine": "9", "Omega": "Ω", "Delta": "∆", "alpha": "α", "beta": "β", "gamma": "γ",
    "lessequal": "≤", "greaterequal": "≥", "notequal": "≠", "approxequal": "≈", "infinity": "∞",
}
for _c in range(0x41, 0x5B):
    GLYPHS[chr(_c)] = chr(_c)
    GLYPHS[chr(_c + 32)] = chr(_c + 32)
for _cp in range(0xC0, 0x180):
    _ch = chr(_cp)
    _n = unicodedata.name(_ch, "")
    _m = re.fullmatch(r"LATIN (CAPITAL|SMALL) LETTER ([A-Z]) WITH (.+)", _n)
    if _m and _m.group(3) in _ACCENTS:
        _base = _m.group(2) if _m.group(1) == "CAPITAL" else _m.group(2).lower()
        GLYPHS.setdefault(_base + _ACCENTS[_m.group(3)], _ch)


def glyph_char(name):
    if name in GLYPHS:
        return GLYPHS[name]
    base = name.split(".", 1)[0].split("_", 1)[0]
    if base in GLYPHS:
        return GLYPHS[base]
    m = re.fullmatch(r"uni([0-9A-Fa-f]{4})+", base)
    if m:
        try:
            return bytes.fromhex(base[3:]).decode("utf-16-be")
        except (ValueError, UnicodeDecodeError):
            return ""
    m = re.fullmatch(r"u([0-9A-Fa-f]{4,6})", base)
    if m and int(m.group(1), 16) <= 0x10FFFF:
        return chr(int(m.group(1), 16))
    return ""


def _utf16(b):
    if len(b) == 1:
        return chr(b[0])
    try:
        return b.decode("utf-16-be")
    except UnicodeDecodeError:
        return ""


def parse_cmap(data):
    """(correspondances code -> texte, plages de codes) d'une CMap ToUnicode (bfchar, bfrange, codespacerange)."""
    mapping, spaces = {}, []
    if not data:
        return mapping, spaces
    lx = Lexer(data, refs=False)
    ops = []
    try:
        while not lx.at_end():
            t = lx.read()
            if isinstance(t, Op):
                if t == "endcodespacerange":
                    for i in range(0, len(ops) - 1, 2):
                        if isinstance(ops[i], bytes) and isinstance(ops[i + 1], bytes) and len(ops[i]) == len(ops[i + 1]) and ops[i]:
                            spaces.append((ops[i], ops[i + 1]))
                elif t == "endbfchar":
                    for i in range(0, len(ops) - 1, 2):
                        if isinstance(ops[i], bytes) and isinstance(ops[i + 1], bytes):
                            mapping[ops[i]] = _utf16(ops[i + 1])
                elif t == "endbfrange":
                    for i in range(0, len(ops) - 2, 3):
                        lo, hi, dst = ops[i], ops[i + 1], ops[i + 2]
                        if not (isinstance(lo, bytes) and isinstance(hi, bytes) and lo and len(lo) == len(hi)):
                            continue
                        a, b = int.from_bytes(lo, "big"), int.from_bytes(hi, "big")
                        if b < a or b - a > 0xFFFF:
                            continue
                        n = len(lo)
                        if isinstance(dst, list):
                            for k, x in enumerate(dst[:b - a + 1]):
                                if isinstance(x, bytes):
                                    mapping[(a + k).to_bytes(n, "big")] = _utf16(x)
                        elif isinstance(dst, bytes) and dst:
                            base = int.from_bytes(dst, "big")
                            for k in range(b - a + 1):
                                try:
                                    v = (base + k).to_bytes(len(dst), "big")
                                except OverflowError:
                                    break
                                mapping[(a + k).to_bytes(n, "big")] = _utf16(v)
                if t.startswith("end") or t.startswith("begin"):
                    ops = []
                continue
            ops.append(t)
            if len(ops) > 300000:
                ops = []
    except (_Bad, ValueError, IndexError, RecursionError):
        pass
    return mapping, spaces


_LIG = str.maketrans({"ﬀ": "ff", "ﬁ": "fi", "ﬂ": "fl", "ﬃ": "ffi", "ﬄ": "ffl", "ﬅ": "st", "ﬆ": "st"})


class Font:
    def __init__(self, doc, fd):
        self.composite = fd.get("Subtype") == "Type0"
        self.to_uni, spaces = {}, []
        tu = doc.resolve(fd.get("ToUnicode"))
        if isinstance(tu, Stream):
            data = decode_stream(doc, tu)
            self.to_uni, spaces = parse_cmap(data or b"")
        self.widths, self.default_w = {}, 500.0
        self.base = [""] * 256
        self.scale = 0.001
        if self.composite:
            desc = doc.rdict((doc.resolve(fd.get("DescendantFonts")) or [None])[0])
            dw = desc.get("DW", 1000)
            self.default_w = float(dw) if isinstance(dw, (int, float)) else 1000.0
            self._cid_widths(doc, doc.resolve(desc.get("W")))
            # longueur des codes : plages de la ToUnicode si elles existent, sinon 2 octets (Identity-H, cas courant)
            self.spaces = spaces or [(b"\x00\x00", b"\xff\xff")]
        else:
            self.spaces = [(b"\x00", b"\xff")]
            enc = doc.resolve(fd.get("Encoding"))
            table = None
            diffs = None
            if isinstance(enc, str) and enc in ENCODINGS:
                table = ENCODINGS[enc]
            elif isinstance(enc, dict):
                be = doc.resolve(enc.get("BaseEncoding"))
                if isinstance(be, str) and be in ENCODINGS:
                    table = ENCODINGS[be]
                diffs = doc.resolve(enc.get("Differences"))
            desc = doc.rdict(fd.get("FontDescriptor"))
            if table is None:  # encodage propre à une police Type1 incluse (cas de LaTeX), sinon WinAnsi
                table = self._builtin(doc, desc) or WIN_ANSI
            self.base = list(table)
            if isinstance(diffs, list):
                code = 0
                for x in diffs:
                    x = doc.resolve(x)
                    if isinstance(x, int):
                        code = x
                    elif isinstance(x, str) and 0 <= code < 256:
                        self.base[code] = glyph_char(x)
                        code += 1
            first = fd.get("FirstChar", 0)
            ws = doc.resolve(fd.get("Widths"))
            if isinstance(ws, list) and isinstance(first, int):
                for k, w in enumerate(ws[:256]):
                    w = doc.resolve(w)
                    if isinstance(w, (int, float)):
                        self.widths[first + k] = float(w)
            mw = desc.get("MissingWidth")
            if isinstance(mw, (int, float)) and mw > 0:
                self.default_w = float(mw)
            if fd.get("Subtype") == "Type3":
                fm = doc.resolve(fd.get("FontMatrix"))
                if isinstance(fm, list) and fm and isinstance(fm[0], (int, float)) and fm[0]:
                    self.scale = abs(float(fm[0]))
        self.lengths = sorted({len(a) for a, _ in self.spaces})

    @staticmethod
    def _builtin(doc, desc):
        """Encodage inclus dans un programme de police Type1 (partie en clair : « dup 12 /fi put »), ou None."""
        ff = doc.resolve(desc.get("FontFile"))
        if not isinstance(ff, Stream):
            return None
        data = decode_stream(doc, ff)
        if not data:
            return None
        n = ff.dict.get("Length1")
        clear = data[:n] if isinstance(n, int) and 0 < n <= len(data) else data.split(b"eexec", 1)[0]
        if b"/Encoding StandardEncoding" in clear:
            return STANDARD
        table, found = [""] * 256, False
        for m in re.finditer(rb"dup[\x00\t\n\x0c\r ]+(\d+)[\x00\t\n\x0c\r ]*/([^\x00\t\n\x0c\r ()<>\[\]{}/%]+)[\x00\t\n\x0c\r ]+put", clear[:200000]):
            code = int(m.group(1))
            if code < 256:
                table[code] = glyph_char(m.group(2).decode("latin-1"))
                found = True
        return table if found else None

    def _cid_widths(self, doc, w):
        if not isinstance(w, list):
            return
        i, count = 0, 0
        while i < len(w) and count < 70000:
            c = doc.resolve(w[i])
            nxt = doc.resolve(w[i + 1]) if i + 1 < len(w) else None
            if isinstance(c, int) and isinstance(nxt, list):
                for k, x in enumerate(nxt[:70000]):
                    x = doc.resolve(x)
                    if isinstance(x, (int, float)):
                        self.widths[c + k] = float(x)
                count += len(nxt)
                i += 2
            elif isinstance(c, int) and isinstance(nxt, int) and i + 2 < len(w):
                x = doc.resolve(w[i + 2])
                if isinstance(x, (int, float)) and 0 <= nxt - c <= 70000:
                    for k in range(c, nxt + 1):
                        self.widths[k] = float(x)
                    count += nxt - c + 1
                i += 3
            else:
                i += 1

    def _code_len(self, s, i):
        for n in self.lengths:
            code = s[i:i + n]
            if len(code) == n and any(len(a) == n and all(a[k] <= code[k] <= b[k] for k in range(n)) for a, b in self.spaces):
                return n
        return self.lengths[0] if self.lengths else 1

    def decode(self, s):
        """[(texte, largeur en unités de glyphe /1000, espace simple)] pour chaque code de la chaîne."""
        out, i = [], 0
        while i < len(s):
            n = self._code_len(s, i) if self.composite else 1
            code = s[i:i + n]
            i += n
            if not code:
                break
            ci = int.from_bytes(code, "big")
            txt = self.to_uni.get(code)
            if txt is None:
                txt = "" if self.composite else self.base[ci]
            out.append((txt, self.widths.get(ci, self.default_w) * self.scale, n == 1 and ci == 32))
        return out


class _NoFont:
    composite = False

    def decode(self, s):
        return [(WIN_ANSI[b], 0.5, b == 32) for b in s]


# ---------- contenu des pages ----------

def _mul(m1, m2):
    a1, b1, c1, d1, e1, f1 = m1
    a2, b2, c2, d2, e2, f2 = m2
    return (a1 * a2 + b1 * c2, a1 * b2 + b1 * d2, c1 * a2 + d1 * c2, c1 * b2 + d1 * d2,
            e1 * a2 + f1 * c2 + e2, e1 * b2 + f1 * d2 + f2)


ID = (1.0, 0.0, 0.0, 1.0, 0.0, 0.0)
_RE_TOK = re.compile(rb"(?:[\x00\t\n\x0c\r ]+|%[^\r\n]*)*(?:(?P<num>[+-]?(?:\d+\.?\d*|\.\d+))(?![^\x00\t\n\x0c\r ()<>\[\]{}/%])"
                     rb"|/(?P<name>[^\x00\t\n\x0c\r ()<>\[\]{}/%]*)|(?P<kw>[^\x00\t\n\x0c\r ()<>\[\]{}/%]+)|(?P<other>.))", re.S)
_RE_EI = re.compile(rb"[\x00\t\n\x0c\r ]EI(?![^\x00\t\n\x0c\r ()<>\[\]{}/%])")


class Extractor:
    def __init__(self, doc, max_text):
        self.doc, self.max_text = doc, max_text
        self.out, self.size = [], 0
        self.fonts = {}
        self.last = None  # (x, y) de fin du dernier texte, dans l'espace de la page
        self.last_size = 0.0
        self.forms = set()

    def emit(self, s):
        self.out.append(s)
        self.size += len(s)
        if self.size > self.max_text:
            raise _Stop()

    def font(self, res, name):
        fonts = self.doc.rdict(res.get("Font")) if res else {}
        ref = fonts.get(name)
        key = ref.num if isinstance(ref, Ref) else (id(res), name)
        if key not in self.fonts:
            fd = self.doc.rdict(ref)
            try:
                self.fonts[key] = Font(self.doc, fd) if fd else _NoFont()
            except (_Bad, ValueError, IndexError, TypeError, KeyError, AttributeError, RecursionError):
                self.fonts[key] = _NoFont()
        return self.fonts[key]

    def page(self, page, res):
        self.last = None
        contents = self.doc.resolve(page.get("Contents"))
        parts = contents if isinstance(contents, list) else [contents]
        data = []
        for p in parts[:1000]:
            st = self.doc.resolve(p)
            if isinstance(st, Stream):
                d = decode_stream(self.doc, st)
                if d:
                    data.append(d)
        if data:
            self.run(b"\n".join(data), self.doc.rdict(res), ID, 0)
        if self.out and self.out[-1] != "\n":
            self.emit("\n")

    def run(self, data, res, ctm, depth):
        doc = self.doc
        lx = Lexer(data, refs=False)
        st = {"ctm": ctm, "font": _NoFont(), "fs": 0.0, "tc": 0.0, "tw": 0.0, "th": 1.0, "tl": 0.0, "rise": 0.0}
        stack = []
        tm = tlm = ID
        args = []
        n = pos = 0
        tok = _RE_TOK.match
        while True:
            n += 1
            if n & 0x3FF == 0:
                doc.budget.check()
            m = tok(data, pos)
            if not m:
                break
            g = m.lastgroup
            pos = m.end()
            if g == "num":  # chemin rapide : nombres, noms et opérateurs (l'essentiel d'un flux de contenu)
                try:
                    args.append(float(m.group(g)))
                except ValueError:
                    args.append(0.0)
                continue
            if g == "name":
                args.append(_name(m.group(g)))
                continue
            if g == "kw":
                op = m.group(g).decode("latin-1")
                if op in ("true", "false", "null"):
                    args.append(op == "true" if op != "null" else None)
                    continue
            else:  # chaîne, tableau, dictionnaire : lecteur complet
                lx.pos = m.start(g)
                try:
                    t = lx.read()
                except (_Bad, ValueError, IndexError, RecursionError):
                    pos = m.start(g) + 1  # caractère illisible : on avance
                    args = []
                    continue
                pos = lx.pos
                if not isinstance(t, Op):
                    args.append(t)
                    if len(args) > 10000:
                        args = []
                continue
            try:
                if op == "BT":
                    tm = tlm = ID
                elif op == "Tf" and len(args) >= 2:
                    st["font"] = self.font(res, str(args[-2]))
                    st["fs"] = float(args[-1]) if isinstance(args[-1], (int, float)) else 0.0
                elif op == "Td" and len(args) >= 2:
                    tlm = tm = _mul((1, 0, 0, 1, float(args[-2]), float(args[-1])), tlm)
                elif op == "TD" and len(args) >= 2:
                    st["tl"] = -float(args[-1])
                    tlm = tm = _mul((1, 0, 0, 1, float(args[-2]), float(args[-1])), tlm)
                elif op == "Tm" and len(args) >= 6:
                    tlm = tm = tuple(float(x) for x in args[-6:])
                elif op == "T*":
                    tlm = tm = _mul((1, 0, 0, 1, 0, -st["tl"]), tlm)
                elif op == "TL" and args:
                    st["tl"] = float(args[-1])
                elif op == "Tc" and args:
                    st["tc"] = float(args[-1])
                elif op == "Tw" and args:
                    st["tw"] = float(args[-1])
                elif op == "Tz" and args:
                    st["th"] = float(args[-1]) / 100.0
                elif op == "Ts" and args:
                    st["rise"] = float(args[-1])
                elif op in ("Tj", "'", '"', "TJ"):
                    if op in ("'", '"'):
                        if op == '"' and len(args) >= 3:
                            st["tw"], st["tc"] = float(args[-3]), float(args[-2])
                        tlm = tm = _mul((1, 0, 0, 1, 0, -st["tl"]), tlm)
                    if args:
                        items = args[-1] if op == "TJ" and isinstance(args[-1], list) else [args[-1]]
                        tm = self.show(items, st, tm)
                elif op == "q":
                    if len(stack) < 256:
                        stack.append(dict(st))
                elif op == "Q":
                    if stack:
                        st = stack.pop()
                elif op == "cm" and len(args) >= 6:
                    st["ctm"] = _mul(tuple(float(x) for x in args[-6:]), st["ctm"])
                elif op == "Do" and args and depth < MAX_FORM_DEPTH:
                    self.form(res, str(args[-1]), st["ctm"], depth)
                elif op == "BI":
                    e = _RE_EI.search(data, pos)
                    pos = e.end() if e else len(data)
            except (TypeError, ValueError, ZeroDivisionError, OverflowError):
                pass
            args = []

    def form(self, res, name, ctm, depth):
        xobjs = self.doc.rdict(res.get("XObject")) if res else {}
        ref = xobjs.get(name)
        key = ref.num if isinstance(ref, Ref) else None
        if key is None or key in self.forms:
            return
        xo = self.doc.resolve(ref)
        if not isinstance(xo, Stream) or xo.dict.get("Subtype") != "Form":
            return
        data = decode_stream(self.doc, xo)
        if not data:
            return
        m = self.doc.resolve(xo.dict.get("Matrix"))
        if isinstance(m, list) and len(m) == 6 and all(isinstance(x, (int, float)) for x in m):
            ctm = _mul(tuple(float(x) for x in m), ctm)
        sub = self.doc.rdict(xo.dict.get("Resources")) or res
        self.forms.add(key)
        try:
            self.run(data, sub, ctm, depth + 1)
        finally:
            self.forms.discard(key)

    def show(self, items, st, tm):
        """Affiche les chaînes de Tj / TJ ; renvoie la nouvelle matrice de texte. Ajoute un espace ou un retour à la
        ligne selon l'écart avec la fin du texte précédent, comme un lecteur qui reconstruit les lignes."""
        fs, th = st["fs"], st["th"]
        for it in items:
            if isinstance(it, (int, float)):
                tm = _mul((1, 0, 0, 1, -float(it) / 1000.0 * fs * th, 0), tm)
                continue
            if not isinstance(it, bytes):
                continue
            m = _mul(tm, st["ctm"])
            size = abs(fs) * math.hypot(m[2], m[3]) or 1.0
            x0, y0 = m[4], m[5]
            glyphs = st["font"].decode(it)
            if not glyphs:
                continue
            text = "".join(g[0] for g in glyphs)
            if self.last is not None:
                ux, uy = m[0], m[1]
                norm = math.hypot(ux, uy) or 1.0
                ux, uy = ux / norm, uy / norm
                dx, dy = x0 - self.last[0], y0 - self.last[1]
                along, across = dx * ux + dy * uy, dy * ux - dx * uy
                prev = self.out[-1] if self.out else "\n"
                if abs(across) > 0.5 * max(size, self.last_size):  # exposants et indices : même ligne
                    if prev != "\n":
                        self.emit("\n")
                elif (along > 0.15 * size or along < -1.0 * size) and not prev.endswith((" ", "\n")) and not text.startswith(" "):
                    self.emit(" ")
            adv = 0.0
            for _, w, sp in glyphs:
                adv += (w * fs + st["tc"] + (st["tw"] if sp else 0.0)) * th
            tm = _mul((1, 0, 0, 1, adv, 0), tm)
            if text:
                self.emit(text)
            e = _mul(tm, st["ctm"])
            self.last, self.last_size = (e[4], e[5]), size
        return tm


# ---------- point d'entrée ----------

def _clean(text, max_text):
    text = text.translate(_LIG)
    text = re.sub(r"[\x00-\x08\x0b-\x1f\x7f�]", "", text)
    lines = (re.sub(r"\s+", " ", x).strip() for x in text.split("\n"))
    return "\n".join(x for x in lines if x)[:max_text]


def pdf_text(path, max_text=1_000_000, budget=TIME_BUDGET):
    """Texte d'un PDF, ou '' (chiffré, scanné, illisible, trop gros). Ne lève jamais d'exception."""
    ex = None
    try:
        if os.path.getsize(path) > MAX_FILE:
            return ""
        with open(path, "rb") as f:
            data = f.read(MAX_FILE + 1)
        head = data.find(b"%PDF-", 0, 1024)
        if head < 0:
            return ""
        doc = Doc(data, Budget(budget))
        if doc.encrypted():
            return ""
        ex = Extractor(doc, max_text)
        for page, res in doc.pages():
            doc.budget.check()
            try:
                ex.page(page, res)
            except _Stop:
                raise
            except Exception:  # page abîmée : on passe à la suivante
                continue
    except _Stop:
        pass
    except Exception:  # fichier abîmé, mémoire, récursion... : on garde ce qui a été lu
        pass
    try:
        return _clean("".join(ex.out), max_text) if ex else ""
    except Exception:
        return ""
