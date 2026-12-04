import pandas as pd

# Load your file
df = pd.read_excel(r"D:\Random\results_final\results_data.xlsx")  # change path as needed

# Clean up Semester column just in case of extra spaces
df["Semester"] = df["Semester"].astype(str).str.strip()
df["Status"] = df["Status"].astype(str).str.strip()

# Map roman numeral semesters to readable column suffixes
sem_map = {
    "I": "I", "II": "II", "III": "III", "IV": "IV",
    "V": "V", "VI": "VI", "VII": "VII", "VIII": "VIII"
}
sem_order = list(sem_map.keys())

key_cols = ["Degree", "Specialization", "Scholar No.", "Name of Candidate"]

# --- Handle duplicate rows (same student+sem, different Status) ---
# Priority: for SPI/CPI -> Ex Exam wins over Regular Exam
# For Result column -> Regular Exam wins over Ex Exam
def status_priority_for_spi(status):
    return 0 if "Ex" in status.lower() and "Regular" not in status.lower() else 1

def status_priority_for_result(status):
    return 0 if "Regular" in status.lower() else 1

df["_spi_priority"] = df["Status"].apply(status_priority_for_spi)
df["_result_priority"] = df["Status"].apply(status_priority_for_result)

# Sort so the preferred row comes first within each student+sem group
df_for_spi = df.sort_values(key_cols + ["Semester", "_spi_priority"])
df_for_result = df.sort_values(key_cols + ["Semester", "_result_priority"])

# Pick first row per group (i.e., highest priority) for SPI/CPI
spi_rows = df_for_spi.groupby(key_cols + ["Semester"], as_index=False).first()
# Pick first row per group for Result
result_rows = df_for_result.groupby(key_cols + ["Semester"], as_index=False).first()

# --- Pivot SPI per semester ---
pivot_spi = spi_rows.pivot_table(
    index=key_cols,
    columns="Semester",
    values="SPI",
    aggfunc="first"
)
pivot_spi.columns = ["SPI_sem_" + sem_map.get(c, c) for c in pivot_spi.columns]
pivot_spi = pivot_spi.reset_index()

# --- Pivot Result per semester ---
pivot_result = result_rows.pivot_table(
    index=key_cols,
    columns="Semester",
    values="Result",
    aggfunc="first"
)
pivot_result.columns = ["Result_sem_" + sem_map.get(c, c) for c in pivot_result.columns]
pivot_result = pivot_result.reset_index()

# Reorder semester columns properly (I to VIII), keep only ones that exist
spi_cols_present = [f"SPI_sem_{s}" for s in sem_order if f"SPI_sem_{s}" in pivot_spi.columns]
result_cols_present = [f"Result_sem_{s}" for s in sem_order if f"Result_sem_{s}" in pivot_result.columns]

# --- Get final CPI from the highest semester per student (using SPI priority rule) ---
sem_rank = {s: i for i, s in enumerate(sem_order)}
spi_rows["_sem_rank"] = spi_rows["Semester"].map(sem_rank)
latest = (
    spi_rows.sort_values("_sem_rank")
    .groupby(key_cols, as_index=False)
    .last()[key_cols + ["CPI"]]
    .rename(columns={"CPI": "CPI_final"})
)

# --- Merge everything together ---
final_df = pivot_spi[key_cols + spi_cols_present].merge(
    pivot_result[key_cols + result_cols_present], on=key_cols
).merge(
    latest, on=key_cols
)

# Final column order (Status removed)
final_cols = key_cols + spi_cols_present + result_cols_present + ["CPI_final"]
final_df = final_df[final_cols]

# Save output
final_df.to_excel(r"D:\Random\results_final\processed_output.xlsx", index=False)
print("Done. Saved as processed_output.xlsx")
print(final_df.head())