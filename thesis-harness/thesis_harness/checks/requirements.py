"""Deterministic checks that only run on behalf of a requirement rule.

None of these encode a requirement. Each is a measuring instrument; the rule in
``requirements/rules.yaml`` supplies the target values (``params``) together with
the verbatim quote from the official document that justifies them.
"""

from __future__ import annotations

import re
import zipfile

from . import Check, Finding, register

_EMU_PER_CM = 360000


def _open(ctx):
    import docx

    if ctx.source_path is None:
        raise RuntimeError("няма път до .docx (пуснете ingest отново)")
    return docx.Document(str(ctx.source_path))


@register
class RequiredHeadings(Check):
    id = "req.required-headings"
    title = "Задължителни раздели"
    description = "params.headings: списък от регулярни изрази; всеки трябва да съвпада с поне едно заглавие."
    requirement = True

    def run(self, ctx):
        heads = [h.text.strip() for h in ctx.doc.headings()]
        for rx in ctx.options.get("headings") or []:
            if not any(re.search(rx, h, re.IGNORECASE) for h in heads):
                yield Finding(self.id, "error", f"Няма заглавие, което да отговаря на „{rx}“.",
                              evidence=["заглавия: " + "; ".join(heads[:12]) + ("…" if len(heads) > 12 else "")])


@register
class PageSetup(Check):
    id = "req.page-setup"
    title = "Полета и размер на страницата"
    description = "params: margins_cm {top,bottom,left,right}, page {width_cm,height_cm}, tolerance_cm (0.1)."
    requirement = True

    def run(self, ctx):
        d = _open(ctx)
        tol = float(ctx.options.get("tolerance_cm", 0.1))
        margins = ctx.options.get("margins_cm") or {}
        page = ctx.options.get("page") or {}
        for i, s in enumerate(d.sections, 1):
            actual = {
                "top": s.top_margin, "bottom": s.bottom_margin, "left": s.left_margin, "right": s.right_margin,
                "width_cm": s.page_width, "height_cm": s.page_height,
            }
            for side, want in list(margins.items()) + list(page.items()):
                got = actual.get(side)
                if got is None:
                    continue
                got_cm = got / _EMU_PER_CM
                if abs(got_cm - float(want)) > tol:
                    yield Finding(self.id, "error",
                                  f"Раздел {i}: {side} = {got_cm:.2f} см, изискване {want} см.",
                                  evidence=[f"word/document.xml, w:sectPr #{i}"])


_W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
_A = "{http://schemas.openxmlformats.org/drawingml/2006/main}"


class _FontBook:
    """Effective font name and size of a run, the way Word resolves them.

    Direct run formatting, then the run's character style and its ``basedOn``
    chain, then the paragraph style and its chain, then ``w:docDefaults``. A
    theme font (``w:asciiTheme``) is looked up in the theme part. Reading only
    the Normal style and the run, as before, called a document whose Times New
    Roman lives in ``docDefaults`` 0% compliant.
    """

    def __init__(self, d):
        styles = d.styles.element
        self.by_id = {s.get(_W + "styleId"): s for s in styles.findall(_W + "style")}
        rpr = styles.find(f"{_W}docDefaults/{_W}rPrDefault/{_W}rPr")
        self.defaults = self._props(rpr)
        self.theme = self._theme_fonts(d)
        self._cache: dict = {}

    @staticmethod
    def _theme_fonts(d) -> dict:
        out: dict = {}
        try:
            part = d.part.part_related_by(
                "http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme")
        except KeyError:
            return out
        from lxml import etree

        root = etree.fromstring(part.blob)
        for kind in ("major", "minor"):
            lat = root.find(f".//{_A}{kind}Font/{_A}latin")
            if lat is not None:
                out[kind] = lat.get("typeface")
        return out

    def _props(self, rpr) -> dict:
        out: dict = {}
        if rpr is None:
            return out
        fonts = rpr.find(_W + "rFonts")
        if fonts is not None:
            if fonts.get(_W + "ascii"):
                out["name"] = fonts.get(_W + "ascii")
            elif fonts.get(_W + "asciiTheme"):
                out["theme"] = fonts.get(_W + "asciiTheme")
        sz = rpr.find(_W + "sz")
        if sz is not None and sz.get(_W + "val"):
            out["size"] = int(sz.get(_W + "val")) / 2
        return out

    def _chain(self, sid) -> list:
        out, seen = [], set()
        while sid and sid in self.by_id and sid not in seen:
            seen.add(sid)
            out.append(sid)
            based = self.by_id[sid].find(_W + "basedOn")
            sid = based.get(_W + "val") if based is not None else None
        return list(reversed(out))

    def style(self, sid) -> dict:
        if sid not in self._cache:
            merged: dict = {}
            for s in self._chain(sid):
                merged = self._merge(merged, self._props(self.by_id[s].find(_W + "rPr")))
            self._cache[sid] = merged
        return self._cache[sid]

    @staticmethod
    def _merge(base: dict, over: dict) -> dict:
        out = dict(base)
        if "name" in over or "theme" in over:
            out.pop("name", None)
            out.pop("theme", None)
        out.update(over)
        return out

    def _name(self, props: dict):
        if "name" in props:
            return props["name"]
        theme = props.get("theme")
        if theme:
            return self.theme.get("major" if theme.startswith("major") else "minor")
        return None

    def resolve(self, para_style_id, run) -> tuple:
        props = dict(self.defaults)
        if para_style_id:
            props = self._merge(props, self.style(para_style_id))
        rpr = run._r.rPr
        if rpr is not None:
            rstyle = rpr.find(_W + "rStyle")
            if rstyle is not None:
                props = self._merge(props, self.style(rstyle.get(_W + "val")))
            props = self._merge(props, self._props(rpr))
        return self._name(props), props.get("size")

    def style_font(self, sid) -> tuple:
        props = self._merge(dict(self.defaults), self.style(sid) if sid else {})
        return self._name(props), props.get("size")


@register
class BodyFont(Check):
    id = "req.body-font"
    title = "Шрифт на основния текст"
    description = (
        "params: name, size_pt, style (по подразбиране Normal), min_share (0.9) – дял на текста с този шрифт."
        " Шрифтът се изчислява като в Word: run → символен стил → стил на абзаца и basedOn → docDefaults."
    )
    requirement = True

    def run(self, ctx):
        d = _open(ctx)
        style_name = ctx.options.get("style", "Normal")
        want_name = ctx.options.get("name")
        want_size = ctx.options.get("size_pt")
        try:
            st = d.styles[style_name]
        except KeyError:
            yield Finding(self.id, "error", f"Стилът „{style_name}“ липсва в документа.")
            return
        book = _FontBook(d)
        base_name, base_size = book.style_font(st.style_id)
        total = matched = 0
        for p in d.paragraphs:
            if p.style is None or p.style.name != style_name:
                continue
            for r in p.runs:
                n = len(r.text.strip())
                if not n:
                    continue
                total += n
                name, size = book.resolve(p.style.style_id, r)
                ok = (not want_name or (name or "").lower() == str(want_name).lower()) and (
                    not want_size or (size is not None and abs(size - float(want_size)) < 0.01)
                )
                matched += n if ok else 0
        share = matched / total if total else 1.0
        need = float(ctx.options.get("min_share", 0.9))
        if share < need:
            yield Finding(self.id, "error",
                          f"Само {share:.0%} от текста в стил „{style_name}“ е {want_name or ''} {want_size or ''} пт"
                          f" (стилът е {base_name} {base_size} пт).",
                          evidence=[f"styles.xml → {style_name} (с basedOn и docDefaults); преки форматирания по run-ове"])


def _body_chars(d) -> int:
    """Characters of text in the body, tables included, whitespace runs collapsed."""
    texts = [p.text for p in d.paragraphs]
    for t in d.tables:
        for row in t.rows:
            for cell in row.cells:
                texts.extend(p.text for p in cell.paragraphs)
    return sum(len(re.sub(r"\s+", " ", x).strip()) for x in texts)


@register
class StandardPages(Check):
    id = "req.std-pages"
    title = "Обем в стандартни страници"
    description = (
        "params: min, max, chars_per_page (1800). Стандартна страница = 1800 знака с интервалите;"
        " брои се текстът на документа, вкл. таблиците. Не зависи от оформлението и от Word."
    )
    requirement = True

    def run(self, ctx):
        d = _open(ctx)
        per = int(ctx.options.get("chars_per_page", 1800))
        chars = _body_chars(d)
        pages = chars / per
        lo, hi = ctx.options.get("min"), ctx.options.get("max")
        if (lo is not None and pages < float(lo)) or (hi is not None and pages > float(hi)):
            yield Finding(self.id, "error",
                          f"Документът е {pages:.1f} стандартни страници ({chars} знака ÷ {per}),"
                          f" изискване: {lo or '–'}…{hi or '–'}.",
                          evidence=["текстът на абзаците и таблиците в word/document.xml"])


@register
class PageCount(Check):
    id = "req.page-count"
    title = "Брой страници"
    description = (
        "params: min, max. Чете docProps/app.xml (<Pages>), което Word записва при запис;"
        " стойността може да липсва или да е остаряла, затова резултатът е предупреждение,"
        " а не грешка. За обем по изискване ползвайте req.std-pages."
    )
    requirement = True

    def run(self, ctx):
        with zipfile.ZipFile(ctx.source_path) as z:
            try:
                xml = z.read("docProps/app.xml").decode("utf-8")
            except KeyError:
                yield Finding(self.id, "info", "Няма docProps/app.xml – броят страници е неизвестен; проверете в Word.")
                return
        m = re.search(r"<Pages>(\d+)</Pages>", xml)
        if not m:
            yield Finding(self.id, "info", "app.xml няма <Pages> – проверете броя страници в Word.")
            return
        pages = int(m.group(1))
        # A document with more standard pages of text than app.xml has pages was
        # not last saved by Word with its layout up to date: the number is stale.
        std = _body_chars(_open(ctx)) / 1800
        if pages < std * 0.5:
            yield Finding(self.id, "warning",
                          f"docProps/app.xml казва {pages} стр., а текстът е около {std:.0f} стандартни страници:"
                          " стойността е остаряла (файлът не е записан последно от Word). Проверете в Word.",
                          evidence=["docProps/app.xml <Pages>"])
            return
        lo, hi = ctx.options.get("min"), ctx.options.get("max")
        if (lo is not None and pages < int(lo)) or (hi is not None and pages > int(hi)):
            yield Finding(self.id, "warning",
                          f"Документът е {pages} стр. според последния запис в Word, изискване: {lo or '–'}…{hi or '–'}."
                          " Проверете в Word.",
                          evidence=["docProps/app.xml <Pages> (според последния запис в Word)"])
