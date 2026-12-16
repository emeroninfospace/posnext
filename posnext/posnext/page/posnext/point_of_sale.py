# Copyright (c) 2015, Frappe Technologies Pvt. Ltd. and Contributors
# License: GNU General Public License v3. See license.txt


import json
from typing import Dict, Optional

import frappe
from frappe.utils import cint, flt, get_datetime
from frappe.utils.nestedset import get_root_of

from erpnext.accounts.doctype.pos_invoice.pos_invoice import get_bundle_availability, get_stock_availability
from erpnext.accounts.doctype.pos_profile.pos_profile import get_child_nodes, get_item_groups
from erpnext.stock.utils import scan_barcode


def get_pos_stock_warehouses(pos_profile, warehouse):
	"""Warehouses whose stock is added up in the POS item list: the POS Profile
	warehouse plus the warehouses in 'Show Stock From Warehouses'
	(custom_stock_warehouses). A group warehouse counts every warehouse under it."""
	warehouses = [warehouse] if warehouse else []
	if not pos_profile or not frappe.get_meta("POS Profile").has_field("custom_stock_warehouses"):
		return warehouses

	selected = frappe.get_all(
		"POS Stock Warehouse",
		filters={"parent": pos_profile, "parenttype": "POS Profile", "parentfield": "custom_stock_warehouses"},
		pluck="warehouse",
		order_by="idx asc",
	)
	for name in selected:
		details = frappe.db.get_value("Warehouse", name, ["is_group", "lft", "rgt"], as_dict=True)
		if not details:
			continue
		if details.is_group:
			children = frappe.get_all(
				"Warehouse",
				filters={"lft": [">", details.lft], "rgt": ["<", details.rgt], "is_group": 0},
				pluck="name",
				order_by="lft asc",
			)
		else:
			children = [name]
		for child in children:
			if child not in warehouses:
				warehouses.append(child)
	return warehouses


def get_total_stock_availability(item_code, warehouses):
	"""ERPNext's POS stock availability, added up over the given warehouses."""
	if len(warehouses) == 1:
		qty, *_ = get_stock_availability(item_code, warehouses[0])
		return qty
	total = 0
	for warehouse in warehouses:
		qty, *_ = get_stock_availability(item_code, warehouse)
		total += flt(qty)
	# avoid float noise such as 424.91700000000003 in the item list
	return flt(total, 6)


def get_stock_qty_map(items, warehouses):
	"""{item_code: stock} for a page of items: the same figure as
	get_total_stock_availability (ERPNext's POS stock availability added up
	over the warehouses), but in three queries for the whole page instead of
	about four queries per item and warehouse."""
	if not items or not warehouses or not all(warehouses):
		return {item.item_code: get_total_stock_availability(item.item_code, warehouses or [None]) for item in items}

	stock_codes = [item.item_code for item in items if item.is_stock_item]
	per_warehouse = {}  # (item_code, warehouse) -> available qty

	if stock_codes:
		params = {"items": tuple(stock_codes), "warehouses": tuple(warehouses)}
		for row in frappe.db.sql(
			"""SELECT item_code, warehouse, actual_qty FROM `tabBin`
			WHERE item_code IN %(items)s AND warehouse IN %(warehouses)s""",
			params,
			as_dict=True,
		):
			per_warehouse[(row.item_code, row.warehouse)] = row.actual_qty or 0

		# qty in submitted POS Invoices not yet consolidated (get_pos_reserved_qty)
		for child_table, qty_column in (("POS Invoice Item", "stock_qty"), ("Packed Item", "qty")):
			for row in frappe.db.sql(
				f"""SELECT p_item.item_code, p_item.warehouse, SUM(p_item.`{qty_column}`) AS reserved
				FROM `tabPOS Invoice` p_inv, `tab{child_table}` p_item
				WHERE p_inv.name = p_item.parent
					AND IFNULL(p_inv.consolidated_invoice, '') = ''
					AND p_item.docstatus = 1
					AND p_item.item_code IN %(items)s
					AND p_item.warehouse IN %(warehouses)s
				GROUP BY p_item.item_code, p_item.warehouse""",
				params,
				as_dict=True,
			):
				key = (row.item_code, row.warehouse)
				per_warehouse[key] = per_warehouse.get(key, 0) - flt(row.reserved)

	# non-stock items: Product Bundles use ERPNext's bundle availability, others 0
	other_codes = [item.item_code for item in items if not item.is_stock_item]
	bundles = set(
		frappe.get_all(
			"Product Bundle", filters={"name": ["in", other_codes], "disabled": 0}, pluck="name"
		)
	) if other_codes else set()

	result = {}
	for item in items:
		if item.is_stock_item or item.item_code in bundles:
			if item.item_code in bundles:
				values = [get_bundle_availability(item.item_code, wh) for wh in warehouses]
			else:
				# ERPNext returns bin qty minus a float reserved qty, so always a float
				values = [flt(per_warehouse.get((item.item_code, wh), 0)) for wh in warehouses]
			if len(values) == 1:
				result[item.item_code] = values[0]
			else:
				total = 0
				for value in values:
					total += flt(value)
				result[item.item_code] = flt(total, 6)
		else:
			result[item.item_code] = 0
	return result


def search_by_term(search_term,custom_show_alternative_item_for_pos_search, warehouse, price_list, stock_warehouses=None):
	result = search_for_serial_or_batch_or_barcode_number(search_term) or {}

	item_code = result.get("item_code", "")
	serial_no = result.get("serial_no", "")
	batch_no = result.get("batch_no", "")
	barcode = result.get("barcode", "")

	if not result:
		return
	item_doc = frappe.get_doc("Item", item_code)

	if not item_doc:
		return
	item = {
		"barcode": barcode,
		"batch_no": batch_no,
		"description": item_doc.description,
		"is_stock_item": item_doc.is_stock_item,
		"item_code": item_doc.name,
		"item_image": item_doc.image,
		"item_name": item_doc.item_name,
		"serial_no": serial_no,
		"stock_uom": item_doc.stock_uom,
		"uom": item_doc.stock_uom,
		"item_uoms": frappe.db.get_all("UOM Conversion Detail", {"parent": item_doc.item_code}, ["uom"], pluck="uom"),
		"custom_is_promo": item_doc.get("custom_is_promo", 0)
	}

	if barcode:
		barcode_info = next(filter(lambda x: x.barcode == barcode, item_doc.get("barcodes", [])), None)
		if barcode_info and barcode_info.uom:
			uom = next(filter(lambda x: x.uom == barcode_info.uom, item_doc.uoms), {})
			item.update(
				{
					"uom": barcode_info.uom,
					"conversion_factor": uom.get("conversion_factor", 1),
				}
			)

	item_stock_qty = get_total_stock_availability(item_code, stock_warehouses or [warehouse])
	item_stock_qty = item_stock_qty // item.get("conversion_factor", 1)
	item.update({"actual_qty": item_stock_qty})

	price = frappe.get_list(
		doctype="Item Price",
		filters={
			"price_list": price_list,
			"item_code": item_code,
			"batch_no": batch_no,
		},
		fields=["uom", "currency", "price_list_rate", "batch_no"],
	)

	def __sort(p):
		p_uom = p.get("uom")

		if p_uom == item.get("uom"):
			return 0
		elif p_uom == item.get("stock_uom"):
			return 1
		else:
			return 2

	# sort by fallback preference. always pick exact uom match if available
	price = sorted(price, key=__sort)

	if len(price) > 0:
		p = price.pop(0)
		item.update(
			{
				"currency": p.get("currency"),
				"price_list_rate": p.get("price_list_rate"),
			}
		)


	return {"items": [item]}


@frappe.whitelist()
def get_items(start, page_length, price_list, item_group, pos_profile, search_term=""):
	warehouse, hide_unavailable_items,custom_show_last_incoming_rate, custom_show_alternative_item_for_pos_search,custom_show_logical_rack, custom_skip_stock_transaction_validation = frappe.db.get_value(
		"POS Profile", pos_profile, ["warehouse", "hide_unavailable_items","custom_show_last_incoming_rate","custom_show_alternative_item_for_pos_search","custom_show_logical_rack", "custom_skip_stock_transaction_validation"]
	)

	# stock shown in the item list: POS warehouse + 'Show Stock From Warehouses'
	stock_warehouses = get_pos_stock_warehouses(pos_profile, warehouse)

	result = []

	if search_term:
		result = search_by_term(search_term,custom_show_alternative_item_for_pos_search, warehouse, price_list, stock_warehouses) or []
		if result:
			return result
	alt_items = []
	if custom_show_alternative_item_for_pos_search:
		alt_items = frappe.db.sql(""" SELECT * FROM `tabAlternative Items` 
 									WHERE parent like %s or parent_item_name like %s or parent_item_description like %s or parent_oem_part_number like %s""",('%' + search_term + '%','%' + search_term + '%','%' + search_term + '%','%' + search_term + '%'),as_dict=1)
	if not frappe.db.exists("Item Group", item_group):
		item_group = get_root_of("Item Group")

	condition = get_conditions(search_term,alt_items)
	condition += get_item_group_condition(pos_profile)

	lft, rgt = frappe.db.get_value("Item Group", item_group, ["lft", "rgt"])

	bin_join_selection, bin_join_condition, bin_valuation_rate = "", "", ""
	if not custom_skip_stock_transaction_validation:
		# LEFT JOIN: items with no Bin in the POS warehouse (e.g. stock received
		# only in another warehouse) must still be listed, with 0 stock.
		bin_join_selection = (
			"LEFT JOIN `tabBin` bin ON bin.item_code = item.name AND bin.warehouse = %(warehouse)s"
		)
		if hide_unavailable_items:
			if len(stock_warehouses) > 1:
				# total stock over all the stock warehouses
				bin_join_condition = """AND (SELECT SUM(stock_bin.actual_qty) FROM `tabBin` stock_bin
					WHERE stock_bin.item_code = item.name
					AND stock_bin.warehouse IN %(stock_warehouses)s) > 0"""
			else:
				bin_join_condition = "AND bin.actual_qty > 0"

		# Incoming rate: POS warehouse first, else the item's rate in another
		# warehouse, else the Item's own valuation rate.
		valuation = """COALESCE(
			NULLIF(bin.valuation_rate, 0),
			(SELECT other_bin.valuation_rate FROM `tabBin` other_bin
				WHERE other_bin.item_code = item.name AND other_bin.valuation_rate > 0
				ORDER BY other_bin.modified DESC LIMIT 1),
			item.valuation_rate,
			0)"""
		bin_valuation_rate = f"{valuation} AS valuation_rate, {valuation} AS custom_valuation_rate,"

	items_data = frappe.db.sql(
		"""
		SELECT
			item.name AS item_code,
			item.custom_oem_part_number,
			item.item_name,
			item.description,
			item.stock_uom,
			{bin_valuation_rate}
			item.image AS item_image,
			item.is_stock_item,
			item.custom_is_promo
		FROM
			`tabItem` item {bin_join_selection}
		WHERE
			item.disabled = 0
			AND item.has_variants = 0
			AND item.is_sales_item = 1
			AND item.is_fixed_asset = 0
			AND item.item_group in (SELECT name FROM `tabItem Group` WHERE lft >= {lft} AND rgt <= {rgt})
			AND {condition}
			{bin_join_condition}
		ORDER BY
			item.name asc
		LIMIT
			{page_length} offset {start}""".format(
			start=cint(start),
			page_length=cint(page_length),
			lft=cint(lft),
			rgt=cint(rgt),
			condition=condition,
			bin_join_selection=bin_join_selection,
			bin_valuation_rate=bin_valuation_rate,
			bin_join_condition=bin_join_condition,
		),
		{"warehouse": warehouse, "stock_warehouses": tuple(stock_warehouses) or ("",)},
		as_dict=1,
	)

	# return (empty) list if there are no results
	if not items_data:
		return result

	# Load UOMs, prices and racks for the whole page in a few queries instead of
	# several queries (and a full Item document) per item.
	item_codes = [item.item_code for item in items_data]

	uoms_by_item = {}
	for row in frappe.get_all(
		"UOM Conversion Detail",
		filters={"parent": ["in", item_codes]},
		fields=["parent", "uom", "conversion_factor"],
		order_by="idx asc",
	):
		uoms_by_item.setdefault(row.parent, []).append(row)

	price_by_item = {}
	for row in frappe.get_all(
		"Item Price",
		filters={"price_list": price_list, "item_code": ["in", item_codes], "selling": True},
		fields=["item_code", "price_list_rate", "currency", "uom", "batch_no"],
		order_by="creation desc",
	):
		# newest price per item, as before
		price_by_item.setdefault(row.item_code, row)

	stock_by_item = get_stock_qty_map(items_data, stock_warehouses or [warehouse])

	rack_by_item = {}
	if custom_show_logical_rack:
		for row in frappe.get_all(
			"Logical Rack",
			filters={"item": ["in", item_codes], "pos_profile": pos_profile},
			fields=["item", "rack_id"],
			order_by="creation asc",
		):
			rack_by_item.setdefault(row.item, row.rack_id)

	for item in items_data:
		if item.item_code in rack_by_item:
			item['rack'] = rack_by_item[item.item_code]
			item['custom_logical_rack'] = rack_by_item[item.item_code]
		uoms = uoms_by_item.get(item.item_code, [])
		item["custom_item_uoms"] = [d.uom for d in uoms]
		item.actual_qty = stock_by_item[item.item_code]
		item.uom = item.stock_uom
		item_price = [price_by_item[item.item_code]] if item.item_code in price_by_item else []

		if not item_price:
			result.append(item)

		for price in item_price:
			uom = next(filter(lambda x: x.uom == price.uom, uoms), {})

			if price.uom != item.stock_uom and uom and uom.conversion_factor:
				item.actual_qty = item.actual_qty // uom.conversion_factor

			result.append(
				{
					**item,
					"price_list_rate": price.get("price_list_rate"),
					"currency": price.get("currency"),
					"uom": price.uom or item.uom,
					"batch_no": price.batch_no,
				}
			)
	return {"items": result}


@frappe.whitelist()
def search_for_serial_or_batch_or_barcode_number(search_value: str) -> Dict[str, Optional[str]]:
	return scan_barcode(search_value)


def get_conditions(search_term,new_items):
	condition = "("

	condition += """(item.name like {search_term}
		or item.item_name like {search_term} or item.description like {search_term} or item.custom_oem_part_number like {search_term}) """.format(
		search_term=frappe.db.escape("%" + search_term + "%")
	)
	if len(new_items) > 0:
		for xx in new_items:
			condition += """or (item.name like {xx}
		or item.item_name like {xx}) """.format(
		xx=frappe.db.escape("%" + xx.item + "%")
	)
	condition += add_search_fields_condition(search_term)
	condition += ")"

	return condition


def add_search_fields_condition(search_term):
	condition = ""
	search_fields = frappe.get_all("POS Search Fields", fields=["fieldname"])
	if search_fields:
		for field in search_fields:
			condition += " or item.`{0}` like {1}".format(
				field["fieldname"], frappe.db.escape("%" + search_term + "%")
			)
	return condition


def get_item_group_condition(pos_profile):
	cond = "and 1=1"
	item_groups = get_item_groups(pos_profile)
	if item_groups:
		cond = "and item.item_group in (%s)" % (", ".join(["%s"] * len(item_groups)))

	return cond % tuple(item_groups)


@frappe.whitelist()
@frappe.validate_and_sanitize_search_inputs
def item_group_query(doctype, txt, searchfield, start, page_len, filters):
	item_groups = []
	cond = "1=1"
	pos_profile = filters.get("pos_profile")

	if pos_profile:
		item_groups = get_item_groups(pos_profile)

		if item_groups:
			cond = "name in (%s)" % (", ".join(["%s"] * len(item_groups)))
			cond = cond % tuple(item_groups)

	return frappe.db.sql(
		""" select distinct name from `tabItem Group`
			where {condition} and (name like %(txt)s) limit {page_len} offset {start}""".format(
			condition=cond, start=start, page_len=page_len
		),
		{"txt": "%%%s%%" % txt},
	)


@frappe.whitelist()
def check_opening_entry(user,value):
	filters = {"user": user, "pos_closing_entry": ["in", ["", None]], "docstatus": 1}
	if value:
		filters['pos_profile'] = value
	open_vouchers = frappe.db.get_all(
		"POS Opening Entry",
		filters=filters,
		fields=["name", "company", "pos_profile", "period_start_date"],
		order_by="period_start_date desc",
	)

	return open_vouchers


@frappe.whitelist()
def create_opening_voucher(pos_profile, company, balance_details):
	balance_details = json.loads(balance_details)

	new_pos_opening = frappe.get_doc(
		{
			"doctype": "POS Opening Entry",
			"period_start_date": frappe.utils.get_datetime(),
			"posting_date": frappe.utils.getdate(),
			"user": frappe.session.user,
			"pos_profile": pos_profile,
			"company": company,
		}
	)
	new_pos_opening.set("balance_details", balance_details)
	new_pos_opening.submit()

	return new_pos_opening.as_dict()


@frappe.whitelist()
def get_past_order_list(search_term, status, pos_profile=None, limit=20):
	"""Recent POSNext Sales Orders, newest first. The search text matches the
	order number, customer or customer name, with or without a status."""
	fields = ["name", "grand_total", "currency", "customer", "transaction_date", "modified"]

	filters = {"custom_is_posnext": 1}
	if pos_profile:
		filters["pos_profile"] = pos_profile
	if status:
		filters["status"] = status

	or_filters = None
	if search_term:
		like = "%{}%".format(search_term)
		or_filters = {"name": ["like", like], "customer": ["like", like], "customer_name": ["like", like]}

	order_list = frappe.db.get_all(
		"Sales Order",
		filters=filters,
		or_filters=or_filters,
		fields=fields,
		page_length=cint(limit) or 20,
		order_by="transaction_date desc, modified desc",
	)

	# Map transaction_date to posting_date and modified to posting_time for frontend compatibility
	for order in order_list:
		order["posting_date"] = order.get("transaction_date")
		order["posting_time"] = get_datetime(order.get("modified")).strftime("%H:%M:%S")

	return order_list


@frappe.whitelist()
def get_invoices_for_return(sales_order):
	"""Submitted Sales Invoices made from a Sales Order: a POSNext order is
	returned with a Credit Note against its invoice."""
	frappe.has_permission("Sales Order", "read", sales_order, throw=True)
	return frappe.db.sql(
		"""
		SELECT DISTINCT si.name, si.posting_date, si.grand_total, si.outstanding_amount
		FROM `tabSales Invoice` si
		INNER JOIN `tabSales Invoice Item` sii ON sii.parent = si.name
		WHERE sii.sales_order = %s AND si.docstatus = 1 AND si.is_return = 0
		ORDER BY si.posting_date DESC, si.name DESC
		""",
		sales_order,
		as_dict=True,
	)


@frappe.whitelist()
def set_customer_info(fieldname, customer, value=""):
	if fieldname == "loyalty_program":
		frappe.db.set_value("Customer", customer, "loyalty_program", value)

	contact = frappe.get_cached_value("Customer", customer, "customer_primary_contact")
	if not contact:
		contact = frappe.db.sql(
			"""
			SELECT parent FROM `tabDynamic Link`
			WHERE
				parenttype = 'Contact' AND
				parentfield = 'links' AND
				link_doctype = 'Customer' AND
				link_name = %s
			""",
			(customer),
			as_dict=1,
		)
		contact = contact[0].get("parent") if contact else None

	if not contact:
		new_contact = frappe.new_doc("Contact")
		new_contact.is_primary_contact = 1
		new_contact.first_name = customer
		new_contact.set("links", [{"link_doctype": "Customer", "link_name": customer}])
		new_contact.save()
		contact = new_contact.name
		frappe.db.set_value("Customer", customer, "customer_primary_contact", contact)

	contact_doc = frappe.get_doc("Contact", contact)
	if fieldname == "email_id":
		contact_doc.set("email_ids", [{"email_id": value, "is_primary": 1}])
		frappe.db.set_value("Customer", customer, "email_id", value)
	elif fieldname == "mobile_no":
		contact_doc.set("phone_nos", [{"phone": value, "is_primary_mobile_no": 1}])
		frappe.db.set_value("Customer", customer, "mobile_no", value)
	contact_doc.save()


@frappe.whitelist()
def get_pos_profile_data(pos_profile):
	pos_profile = frappe.get_doc("POS Profile", pos_profile)
	pos_profile = pos_profile.as_dict()

	_customer_groups_with_children = []
	for row in pos_profile.customer_groups:
		children = get_child_nodes("Customer Group", row.customer_group)
		_customer_groups_with_children.extend(children)
	for row in pos_profile.payments:
		if row.default:
			pos_profile['default_payment'] = row.mode_of_payment
	pos_profile.customer_groups = _customer_groups_with_children
	return pos_profile


@frappe.whitelist()
def create_customer(customer):
	if not frappe.db.exists("Customer", customer):
		frappe.get_doc({"doctype": "Customer", "customer_name": customer}).insert()


from frappe.utils.file_manager import save_file
from frappe.utils.pdf import get_pdf

@frappe.whitelist()
def generate_pdf_and_save(docname, doctype, print_format=None):
	# Get the HTML content of the print format
	data = frappe.get_doc(doctype,docname)
	html = frappe.get_print(doctype, docname, print_format)

	# Generate PDF from HTML
	pdf_data = get_pdf(html)

	# Define file name
	file_name = f"{data.customer_name + docname.split('-')[-1]}.pdf"

	# Save the PDF as a file
	file_doc = save_file(file_name, pdf_data, doctype, docname, is_private=0)
	return file_doc

@frappe.whitelist()
def make_sales_return(source_name, target_doc=None):
	from erpnext.controllers.sales_and_purchase_return import make_return_doc

	return make_return_doc("Sales Invoice", source_name, target_doc)


@frappe.whitelist()
def get_lcr(customer=None, item_code=None):
	d = None
	if customer and item_code:
		# values are passed as query parameters (they used to be pasted into the SQL)
		d = frappe.db.sql(
			"""
			SELECT item.rate FROM `tabSales Invoice Item` item
			INNER JOIN `tabSales Invoice` SI ON SI.name = item.parent
			WHERE SI.customer = %(customer)s AND item.item_code = %(item_code)s
				AND SI.docstatus = 1
			ORDER BY SI.creation DESC
			LIMIT 1
			""",
			{"customer": customer, "item_code": item_code},
			as_dict=True,
		)
	if d:
		return d[0].rate
	else:
		return 0

@frappe.whitelist()
def get_uoms(item_code):
	d = frappe.db.get_all("UOM Conversion Detail", {"parent": item_code}, ["uom"], pluck="uom")
	if d:
		return d
	else:
		return []
	
@frappe.whitelist()
def get_barcodes(item_code):
	return frappe.db.get_all("Item Barcode", filters={"parent": item_code}, fields=["barcode"])
