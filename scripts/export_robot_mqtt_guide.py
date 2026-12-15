"""Export the MQTT runbook to Word; requires python-docx."""
import argparse
import re
from pathlib import Path

from docx import Document
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Inches, Pt, RGBColor


ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "ROBOT_MQTT.md"
OUTPUT = ROOT / "HUONG_DAN_SU_DUNG_MQTT_EMQX.docx"


def inline(paragraph, text):
    text = re.sub(r"\[([^\]]+)\]\(([^)]+)\)", r"\1 (\2)", text)
    for token in re.split(r"(\*\*[^*]+\*\*|`[^`]+`)", text):
        if token.startswith("**") and token.endswith("**") and len(token) > 4:
            paragraph.add_run(token[2:-2]).bold = True
        elif token.startswith("`") and token.endswith("`") and len(token) > 2:
            run = paragraph.add_run(token[1:-1])
            run.font.name = "Consolas"
            run.font.size = Pt(9.5)
        elif token:
            paragraph.add_run(token)


def export(output):
    doc = Document()
    doc.core_properties.title = "Hướng dẫn sử dụng MQTT qua EMQX cho robot ESP32"
    section = doc.sections[0]
    section.page_width, section.page_height = Inches(8.27), Inches(11.69)
    section.left_margin = section.right_margin = Inches(0.75)
    section.top_margin = section.bottom_margin = Inches(0.72)
    normal = doc.styles["Normal"]
    normal.font.name, normal.font.size = "Calibri", Pt(11)
    normal.paragraph_format.space_after = Pt(7)
    doc.styles["Heading 1"].font.color.rgb = RGBColor.from_string("164B74")

    footer = section.footer.paragraphs[0]
    footer.add_run("DRobotExam • Hướng dẫn MQTT / EMQX                                          Trang ")
    page = OxmlElement("w:fldSimple")
    page.set(qn("w:instr"), "PAGE")
    footer._p.append(page)
    for run in footer.runs:
        run.font.size = Pt(9)
        run.font.color.rgb = RGBColor.from_string("546577")

    lines = SOURCE.read_text(encoding="utf-8").splitlines()
    i = 0
    while i < len(lines):
        line = lines[i]
        i += 1
        if not line.strip():
            continue
        if line.startswith("# "):
            doc.add_paragraph(line[2:], "Title")
        elif line.startswith("## "):
            doc.add_heading(line[3:], level=1)
        elif line.startswith("```"):
            code = []
            while i < len(lines) and not lines[i].startswith("```"):
                code.append(lines[i])
                i += 1
            i += 1
            p = doc.add_paragraph()
            p.paragraph_format.keep_together = True
            p.paragraph_format.left_indent = Inches(.16)
            run = p.add_run("\n".join(code))
            run.font.name, run.font.size = "Consolas", Pt(9.5)
        elif line.startswith("|"):
            rows = []
            while True:
                values = [item.strip() for item in line.strip("|").split("|")]
                if not all(re.fullmatch(r":?-+:?", item) for item in values):
                    rows.append(values)
                if i >= len(lines) or not lines[i].startswith("|"):
                    break
                line = lines[i]
                i += 1
            table = doc.add_table(rows=0, cols=len(rows[0]), style="Light Shading Accent 1")
            for index, row in enumerate(rows):
                record = table.add_row()
                record._tr.get_or_add_trPr().append(OxmlElement("w:cantSplit"))
                if index == 0:
                    record._tr.get_or_add_trPr().append(OxmlElement("w:tblHeader"))
                for cell, value in zip(record.cells, row):
                    inline(cell.paragraphs[0], value)
            doc.add_paragraph().paragraph_format.space_after = Pt(0)
        else:
            style = "List Bullet" if line.startswith("- ") else "Normal"
            text = [line[2:] if style == "List Bullet" else line.strip()]
            while i < len(lines) and lines[i].strip() and not re.match(r"^(#|```|\||- |\d+\. )", lines[i]):
                text.append(lines[i].strip())
                i += 1
            inline(doc.add_paragraph(style=style), " ".join(text))

    doc.save(output)
    print(output.name)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=OUTPUT)
    export(parser.parse_args().output)
