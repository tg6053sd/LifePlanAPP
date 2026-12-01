"""家計簿Excelの月別シート（01〜12。マネーフォワードの明細を貼ったもの）を、MFの明細CSVと同じ形の1ファイルにまとめる。

使い方: python3 scripts/excel-to-mf-csv.py 家計簿.xlsx 出力.csv
できたCSVはアプリの「⚙️設定 > 取り込み」で読み込む（下見してから取り込む）。
明細はお金の記録なので、リポジトリには入れないこと。
"""
import csv
import sys
import warnings

import openpyxl

warnings.filterwarnings("ignore")
HEAD = ["計算対象", "日付", "内容", "金額（円）", "保有金融機関", "大項目", "中項目", "メモ", "振替", "ID"]


def main(src, dst):
    wb = openpyxl.load_workbook(src, data_only=True, read_only=True)
    n = 0
    with open(dst, "w", newline="", encoding="utf-8-sig") as f:
        w = csv.writer(f)
        w.writerow(HEAD)
        for name in [f"{i:02d}" for i in range(1, 13)]:
            if name not in wb.sheetnames:
                continue
            rows = wb[name].iter_rows(values_only=True)
            head = [str(h or "").strip() for h in next(rows, [])]
            if not any(head):
                continue  # まだ明細を貼っていない月
            if head[: len(HEAD)] != HEAD:
                print(f"シート{name}: 見出しがMFの形ではないので飛ばします", file=sys.stderr)
                continue
            for r in rows:
                if not r or not r[1] or not r[9]:
                    continue
                w.writerow(["" if v is None else v for v in r[: len(HEAD)]])
                n += 1
    print(f"{n}件を書き出しました: {dst}")


if __name__ == "__main__":
    main(*sys.argv[1:3])
