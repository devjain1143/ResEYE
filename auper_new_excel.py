import pdfplumber
import os
import pandas as pd

p = r"D:\Random\results_final"
o = os.path.join(p, "results_data.xlsx")
data = []

for f in sorted(os.listdir(p)):
    if f.endswith(".pdf"):
        print("processing", f)
        fp = os.path.join(p, f)
        try:
            with pdfplumber.open(fp) as pdf:
                page = pdf.pages[0]
                tabs = page.extract_tables()
                
                # Using index-based lookup for the info table
                info_list = [r[1] for r in tabs[0]]
                
                # Using index-based lookup for performance table
                # Assuming SPI is at index 0 and CPI is at index 1 in the second row
                perf_row = tabs[2][1]
                
                data.append({
                    "Degree": info_list[0],
                    "Specialization": info_list[1],
                    "Scholar No.": info_list[2],
                    "Semester": info_list[3],
                    "Academic Year": info_list[4],
                    "Name of Candidate": info_list[5],
                    "Status": info_list[6],
                    "SPI": perf_row[0],
                    "CPI": perf_row[1],
                    "Result": perf_row[2]
                })
        except Exception as e:
            print(f"error in {f}: {e}")
            pass

if data:
    pd.DataFrame(data).to_excel(o, index=False)