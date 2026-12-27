# stock

    python3 -m stock low             products to reorder
    python3 -m stock count SKU N     set the number in stock
    python3 -m stock order           file for the wholesaler (order.csv)

`products.csv` is edited by hand in a spreadsheet, so empty cells and spaces happen.
`order.csv` is read by the wholesaler's import. Its columns are fixed: `sku,name,quantity`.
