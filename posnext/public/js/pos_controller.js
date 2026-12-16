frappe.provide('posnext.PointOfSale');
var selected_item = null

posnext.PointOfSale.Controller = class {
	constructor(wrapper) {
		console.log("CONTROLLLLLERE")
		this.wrapper = $(wrapper).find('.layout-main-section');
		this.page = wrapper.page;
		frappe.run_serially([
			() => this.reload_status = false,
			() => this.check_opening_entry(""),
			() => this.reload_status = true,
		]);

		this.setup_form_events();

	}
	setup_form_events() {
		frappe.ui.form.on('Sales Order', {
			after_save: function (frm) {
				if (!frm.doc.pos_profile) return;

				frappe.db.get_doc('POS Profile', frm.doc.pos_profile)
					.then(pos_profile => {
						if (pos_profile.custom_stock_update) {
							frm.set_value('update_stock', 0);
							// frm.save();
						}
					});
			}
		});
	}


	fetch_opening_entry(value) {
		return frappe.call("posnext.posnext.page.posnext.point_of_sale.check_opening_entry", { "user": frappe.session.user, "value": value });
	}

	check_opening_entry(value = "") {
		this.fetch_opening_entry(value).then((r) => {
			if (r.message.length) {
				// assuming only one opening voucher is available for the current user
				this.prepare_app_defaults(r.message[0]);
			} else {
				this.create_opening_voucher();
			}
		});
	}

	create_opening_voucher() {
		const me = this;
		const table_fields = [
			{
				fieldname: "mode_of_payment", fieldtype: "Link",
				in_list_view: 1, label: "Mode of Payment",
				options: "Mode of Payment", reqd: 1
			},
			{
				fieldname: "opening_amount", fieldtype: "Currency",
				in_list_view: 1, label: "Opening Amount",
				options: "company:company_currency",
				change: function () {
					dialog.fields_dict.balance_details.df.data.some(d => {
						if (d.idx == this.doc.idx) {
							d.opening_amount = this.value;
							dialog.fields_dict.balance_details.grid.refresh();
							return true;
						}
					});
				}
			}
		];
		const fetch_pos_payment_methods = () => {
			const pos_profile = dialog.fields_dict.pos_profile.get_value();
			if (!pos_profile) return;
			frappe.db.get_doc("POS Profile", pos_profile).then(({ payments }) => {
				dialog.fields_dict.balance_details.df.data = [];
				payments.forEach(pay => {
					const { mode_of_payment } = pay;
					dialog.fields_dict.balance_details.df.data.push({ mode_of_payment, opening_amount: '0' });
				});
				dialog.fields_dict.balance_details.grid.refresh();
			});
		}
		const dialog = new frappe.ui.Dialog({
			title: __('Create POS Opening Entry'),
			static: true,
			fields: [
				{
					fieldtype: 'Link', label: __('Company'), default: frappe.defaults.get_default('company'),
					options: 'Company', fieldname: 'company', reqd: 1
				},
				{
					fieldtype: 'Link', label: __('POS Profile'),
					options: 'POS Profile', fieldname: 'pos_profile', reqd: 1,
					get_query: () => pos_profile_query(),
					onchange: () => fetch_pos_payment_methods()
				},
				{
					fieldname: "balance_details",
					fieldtype: "Table",
					label: "Opening Balance Details",
					cannot_add_rows: false,
					in_place_edit: true,
					reqd: 1,
					data: [],
					fields: table_fields
				}
			],
			primary_action: async function ({ company, pos_profile, balance_details }) {
				if (!balance_details.length) {
					frappe.show_alert({
						message: __("Please add Mode of payments and opening balance details."),
						indicator: 'red'
					})
					return frappe.utils.play_sound("error");
				}

				// filter balance details for empty rows
				balance_details = balance_details.filter(d => d.mode_of_payment);

				const method = "posnext.posnext.page.posnext.point_of_sale.create_opening_voucher";
				const res = await frappe.call({ method, args: { pos_profile, company, balance_details }, freeze: true });
				!res.exc && me.prepare_app_defaults(res.message);
				dialog.hide();
			},
			primary_action_label: __('Submit')
		});
		dialog.show();
		const pos_profile_query = () => {
			return {
				query: 'erpnext.accounts.doctype.pos_profile.pos_profile.pos_profile_query',
				filters: { company: dialog.fields_dict.company.get_value() }
			}
		};
	}

	async prepare_app_defaults(data) {
		this.pos_opening = data.name;
		this.company = data.company;
		this.pos_profile = data.pos_profile;
		this.pos_opening_time = data.period_start_date;
		this.item_stock_map = {};
		this.settings = {};
		window.current_pos_profile = this.pos_profile
		frappe.db.get_value('Stock Settings', undefined, 'allow_negative_stock').then(({ message }) => {
			this.allow_negative_stock = flt(message.allow_negative_stock) || false;
		});

		frappe.call({
			method: "posnext.posnext.page.posnext.point_of_sale.get_pos_profile_data",
			args: { "pos_profile": this.pos_profile },
			callback: (res) => {
				const profile = res.message;

				Object.assign(this.settings, profile);
				this.settings.customer_groups = profile.customer_groups.map(group => group.name);

				this.make_app();
			}
		});
	}

	set_opening_entry_status() {
		this.page.set_title_sub(
			`<span class="indicator orange">
				<a class="text-muted" href="#Form/POS%20Opening%20Entry/${this.pos_opening}">
					Opened at ${moment(this.pos_opening_time).format("Do MMMM, h:mma")}
				</a>
			</span>`);
	}

	make_app() {
		this.prepare_dom();
		this.prepare_components();
		this.prepare_menu();
		this.make_new_invoice();
	}

	prepare_dom() {
		this.wrapper.append(
			`<div class="point-of-sale-app"></div>`
		);

		this.$components_wrapper = this.wrapper.find('.point-of-sale-app');
	}

	prepare_components() {
		this.init_item_selector();
		this.init_item_details();
		this.init_item_cart();
		this.init_payments();
		this.init_recent_order_list();
		this.init_order_summary();
	}

	prepare_menu() {
		this.page.clear_menu();
		if (this.settings.custom_show_open_form_view) {
			this.page.add_menu_item(__("Open Form View"), this.open_form_view.bind(this), false, 'Ctrl+F');
		}
		if (this.settings.custom_show_toggle_recent_orders) {
			this.page.add_menu_item(__("Toggle Recent Orders"), this.toggle_recent_order.bind(this), false, 'Ctrl+O');
		}
		if (this.settings.custom_show_save_as_draft) {
			this.page.add_menu_item(__("Save as Draft"), this.save_draft_invoice.bind(this), false, 'Ctrl+S');
		}
		if (this.settings.custom_show_close_the_pos) {
			this.page.add_menu_item(__('Close the POS'), this.close_pos.bind(this), false, 'Shift+Ctrl+C');
		}
	}

	open_form_view() {
		frappe.model.sync(this.frm.doc);
		frappe.set_route("Form", this.frm.doc.doctype, this.frm.doc.name);
	}

	toggle_recent_order() {
		const show = this.recent_order_list.$component.is(':hidden');
		this.toggle_recent_order_list(show);
	}

	save_draft_invoice() {
		if (!this.$components_wrapper.is(":visible")) return;
		console.log(this.frm.doc.items)
		if (this.frm.doc.items.length == 0) {
			frappe.show_alert({
				message: __("You must add atleast one item to save it as draft."),
				indicator: 'red'
			});
			frappe.utils.play_sound("error");
			return;
		}

		this.frm.save(undefined, undefined, undefined, () => {
			frappe.show_alert({
				message: __("There was an error saving the document."),
				indicator: 'red'
			});
			frappe.utils.play_sound("error");
		}).then(() => {
			frappe.run_serially([
				() => frappe.dom.freeze(),
				() => this.make_new_invoice(false),
				() => frappe.dom.unfreeze()


			]);



		});
	}

	close_pos() {
		if (!this.$components_wrapper.is(":visible")) return;

		let voucher = frappe.model.get_new_doc('POS Closing Entry');
		voucher.pos_profile = this.frm.doc.pos_profile;
		voucher.user = frappe.session.user;
		voucher.company = this.frm.doc.company;
		voucher.pos_opening_entry = this.pos_opening;
		voucher.period_end_date = frappe.datetime.now_datetime();
		voucher.posting_date = frappe.datetime.now_date();
		voucher.posting_time = frappe.datetime.now_time();
		frappe.set_route('Form', 'POS Closing Entry', voucher.name);
	}

	init_item_selector() {
		if (this.frm) {
			this.frm.doc.set_warehouse = this.settings.warehouse
		}
		// Set window.cur_pos for access from other modules
		window.cur_pos = this;
		this.item_selector = new posnext.PointOfSale.ItemSelector({
			wrapper: this.$components_wrapper,
			pos_profile: this.pos_profile,
			settings: this.settings,
			reload_status: this.reload_status,
			currency: this.settings.currency,
			events: {
				check_opening_entry: () => this.check_opening_entry(),
				item_selected: args => this.on_cart_update(args),
				init_item_cart: () => this.init_item_cart(),
				init_item_details: () => this.init_item_details(),
				change_items: (args) => this.change_items(args),
				get_frm: () => this.frm || {}
			}
		})
	}
	change_items(items) {
		var me = this
		this.frm = items;
		this.cart.load_invoice()
	}

	init_item_cart() {
		this.cart = new posnext.PointOfSale.ItemCart({
			wrapper: this.$components_wrapper,
			settings: this.settings,
			events: {
				get_frm: () => this.frm,
				remove_item_from_cart: (item) => {
					this.item_details.current_item = item
					this.item_details.name = item.name
					this.item_details.doctype = item.doctype

				},
				form_updated: (item, field, value) => {
					this.item_details.current_item = item
					const item_row = frappe.model.get_doc(item.doctype, item.name);
					if (field === 'qty' && this.frm.doc.is_return && value >= 0) {
						frappe.throw("Qty must be negative for return document")
					}
					if (item_row && item_row[field] != value) {
						const args = {
							field,
							value,
							item: this.item_details.current_item
						};
						return this.on_cart_update(args);
					}

					return Promise.resolve();
				},
				cart_item_clicked: (item) => {

					const item_row = this.get_item_from_frm(item);

					if (selected_item && selected_item['name'] == item['name']) {
						selected_item = null;
						this.item_details.toggle_item_details_section(null);
					} else {
						selected_item = item_row;
						this.item_details.toggle_item_details_section(item_row);
					}
					// this.item_details.toggle_item_details_section(item_row);
				},

				numpad_event: (value, action) => this.update_item_field(value, action),

				checkout: () => this.save_and_checkout(),

				edit_cart: () => this.payment.edit_cart(),
				save_draft_invoice: () => this.save_draft_invoice(),
				toggle_recent_order: () => this.toggle_recent_order(),
				customer_details_updated: (details) => {
					this.customer_details = details;
					// will add/remove LP payment method
					this.payment.render_loyalty_points_payment_mode();
				}
			}
		})
	}

	init_item_details() {
		this.item_details = new posnext.PointOfSale.ItemDetails({
			wrapper: this.$components_wrapper,
			settings: this.settings,
			events: {
				get_frm: () => this.frm,

				toggle_item_selector: (minimize) => {
					this.item_selector.resize_selector(minimize);
					this.cart.toggle_numpad(minimize);
				},

				form_updated: (item, field, value) => {
					const item_row = frappe.model.get_doc(item.doctype, item.name);
					if (field === 'qty' && this.frm.doc.is_return && value >= 0) {
						frappe.throw("Qty must be negative for return document")
					}
					if (item_row && item_row[field] != value) {
						const args = {
							field,
							value,
							item: this.item_details.current_item
						};
						return this.on_cart_update(args);
					}

					return Promise.resolve();
				},

				highlight_cart_item: (item) => {
					const cart_item = this.cart.get_cart_item(item);
					this.cart.toggle_item_highlight(cart_item);
				},

				item_field_focused: (fieldname) => {
					this.cart.toggle_numpad_field_edit(fieldname);
				},
				set_value_in_current_cart_item: (selector, value) => {
					this.cart.update_selector_value_in_cart_item(selector, value, this.item_details.current_item);
				},
				clone_new_batch_item_in_frm: (batch_serial_map, item) => {
					// called if serial nos are 'auto_selected' and if those serial nos belongs to multiple batches
					// for each unique batch new item row is added in the form & cart
					Object.keys(batch_serial_map).forEach(batch => {
						const item_to_clone = this.frm.doc.items.find(i => i.name == item.name);
						const new_row = this.frm.add_child("items", { ...item_to_clone });
						// update new serialno and batch
						new_row.batch_no = batch;
						new_row.serial_no = batch_serial_map[batch].join(`\n`);
						new_row.qty = batch_serial_map[batch].length;
						this.frm.doc.items.forEach(row => {
							if (item.item_code === row.item_code) {
								this.update_cart_html(row);
							}
						});
					})
				},
				remove_item_from_cart: () => this.remove_item_from_cart(),
				get_item_stock_map: () => this.item_stock_map,
				close_item_details: () => {
					selected_item = null
					this.item_details.toggle_item_details_section(null);
					this.cart.prev_action = null;
					this.cart.toggle_item_highlight();
				},
				get_available_stock: (item_code, warehouse) => this.get_available_stock(item_code, warehouse)
			}
		});
		if (selected_item) {
			this.item_details.toggle_item_details_section(selected_item);
		}
	}

	init_payments() {
		this.payment = new posnext.PointOfSale.Payment({
			wrapper: this.$components_wrapper,
			settings: this.settings,
			events: {
				get_frm: () => this.frm || {},

				get_customer_details: () => this.customer_details || {},

			toggle_other_sections: (show) => {
				if (show) {
					this.item_details.$component.is(':visible') ? this.item_details.$component.css('display', 'none') : '';
					this.item_selector.toggle_component(false);
				} else {
					this.item_selector.toggle_component(true);
				}
			},

			show_edit_cart_btn: () => {
				// Show "Edit Cart" button when payment screen is visible
				this.cart.toggle_checkout_btn(false);
			},

			submit_invoice: async () => {
					console.log("Submit button clicked");

					try {
						const current_user = frappe.session.user;
						console.log("Current user:", current_user);

						const sales_person_response = await frappe.call({
							method: 'frappe.client.get_list',
							args: {
								doctype: 'Sales Person',
								filters: {
									'custom_user': current_user
								},
								fields: ['name'],
								limit: 1
							}
						});

						if (sales_person_response.message && sales_person_response.message.length > 0) {
							const sales_person_name = sales_person_response.message[0].name;
							console.log("Found Sales Person:", sales_person_name);

							// Set custom_sales_person field in Sales Order
							this.frm.doc.custom_sales_person = sales_person_name;

							// Clear existing sales_team and add new entry
							this.frm.clear_table("sales_team");
							this.frm.add_child("sales_team", {
								sales_person: sales_person_name,
								allocated_percentage: 100
							});

							console.log("Sales person set in sales_team and custom_sales_person");
						} else {
							console.log("No Sales Person found for user:", current_user);
						}

						// For Sales Orders - just submit without payment validation
						const r = await this.frm.savesubmit();
						console.log("Submit successful:", r);

						// Hide payment
						this.payment.toggle_component(false);

						// Show success
						frappe.show_alert({
							indicator: 'green',
							message: __('Sales Order {0} created successfully', [r.doc.name])
						});

						// Show receipt dialog
						this.show_receipt_dialog(r.doc.name);
					} catch (error) {
						console.error('Submit error:', error);
						frappe.msgprint(__('Error: {0}', [error.message || 'Unknown error']));
					}
				}
			}
		});
	}

	show_receipt_dialog(order_name) {
		const me = this;

		const dialog = new frappe.ui.Dialog({
			title: __('Order Submitted Successfully'),
			fields: [
				{
					fieldtype: 'HTML',
					options: `
                    <div style="text-align: center; padding: 30px;">
                        <div style="font-size: 64px; color: #28a745; margin-bottom: 20px;">
                            ✓
                        </div>
                        <h3 style="margin-bottom: 10px;">${__('Sales Order {0} Created', [order_name])}</h3>
                        
                        <div style="display: flex; gap: 15px; justify-content: center; flex-wrap: wrap; margin-top: 40px;">
                            <button class="btn btn-primary btn-lg btn-print-receipt" style="padding: 15px 40px;">
                                <i class="fa fa-print"></i> ${__('Print Receipt')}
                            </button>
                            <!--<button class="btn btn-default btn-lg btn-email-receipt" style="padding: 15px 40px;">
                                <i class="fa fa-envelope"></i> ${__('Email Receipt')}
                            </button>-->
                            <button class="btn btn-success btn-lg btn-whatsapp-share" style="padding: 15px 40px; background: #25D366; border-color: #25D366; color: white;">
                                <i class="fa fa-whatsapp"></i> ${__('WhatsApp Share')}
                            </button>
                            <button class="btn btn-info btn-lg btn-new-order" style="padding: 15px 40px;">
                                <i class="fa fa-plus"></i> ${__('New Order')}
                            </button>
                        </div>
                    </div>
                `
				}
			]
		});

		dialog.show();

		// Print button
		dialog.$wrapper.find('.btn-print-receipt').click(() => {
			dialog.hide();
			frappe.set_route('print', 'Sales Order', order_name);
		});

		// Email button  
		// dialog.$wrapper.find('.btn-email-receipt').click(() => {
		// 	dialog.hide();
		// 	frappe.set_route('Form', 'Sales Order', order_name);
		// 	setTimeout(() => {
		// 		if (cur_frm) {
		// 			cur_frm.email_doc();
		// 		}
		// 	}, 1000);
		// });

		// WhatsApp button
		dialog.$wrapper.find('.btn-whatsapp-share').click(() => {
			dialog.hide();
			me.send_whatsapp(order_name);
		});

		// New order button
		dialog.$wrapper.find('.btn-new-order').click(() => {
			dialog.hide();
			me.make_new_invoice();
		});
	}

	send_whatsapp(order_name) {
		const me = this;

		// Get customer phone number
		frappe.db.get_doc('Sales Order', order_name).then(doc => {
			frappe.db.get_value('Customer', doc.customer, 'mobile_no').then(r => {
				const phone = r.message.mobile_no;

				if (!phone) {
					frappe.msgprint(__('Customer does not have a mobile number'));
					return;
				}

				// ---- Build the receipt print URL ----
				// Example: http(s)://yourdomain.com/print/Sales%20Order/SAL-ORD-2025-00098?format=Standard&no_letterhead=1
				const base_url = window.location.origin;
				const receipt_url = `${base_url}/printview?doctype=Sales%20Order&name=${order_name}&format=Sales%20Order&no_letterhead=0&letterhead=Abitos`;

				// ---- Build the WhatsApp message including the link ----
				const message_template =
					`Hello ${doc.customer},\n` +
					`Your order ${order_name} has been confirmed.\n\n` +
					`Order Total: ${format_currency(doc.grand_total, doc.currency)}\n\n` +
					`View and download your receipt:\n${receipt_url}\n\n` +
					`Thank you for your business!`;

				// Show WhatsApp dialog (pre-fill message with the link)
				const whatsapp_dialog = new frappe.ui.Dialog({
					title: __('Share via WhatsApp'),
					fields: [
						{
							fieldtype: 'Data',
							fieldname: 'phone',
							label: __('Phone Number'),
							default: phone,
							reqd: 1
						},
						{
							fieldtype: 'Small Text',
							fieldname: 'message',
							label: __('Message'),
							default: message_template,
							reqd: 1
						}
					],
					primary_action_label: __('Send WhatsApp'),
					primary_action: function (values) {
						// Clean phone number (remove spaces, dashes, etc)
						let clean_phone = values.phone.replace(/[^0-9+]/g, '');

						// WhatsApp needs URI-encoded message
						const message = encodeURIComponent(values.message);
						const whatsapp_url = `https://wa.me/${clean_phone}?text=${message}`;

						// Open WhatsApp in new tab with the message
						window.open(whatsapp_url, '_blank');

						whatsapp_dialog.hide();

						frappe.show_alert({
							indicator: 'green',
							message: __('WhatsApp opened successfully')
						});
					}
				});

				whatsapp_dialog.show();
			});
		});
	}

	init_recent_order_list() {
		this.recent_order_list = new posnext.PointOfSale.PastOrderList({
			wrapper: this.$components_wrapper,
			events: {
				open_invoice_data: (name) => {
					// Always load as Sales Order since we only show Sales Orders
					frappe.db.get_doc('Sales Order', name).then((doc) => {
						this.order_summary.load_summary_of(doc);
					});
				},
				reset_summary: () => this.order_summary.toggle_summary_placeholder(true),
				previous_screen: () => {
					this.recent_order_list.toggle_component(false);
					this.cart.load_invoice()
					this.item_selector.toggle_component(true)
					this.wrapper.find('.past-order-summary').css("display", "none");
				},
			},
			settings: this.settings,
		})
	}

	init_order_summary() {
		this.order_summary = new posnext.PointOfSale.PastOrderSummary({
			wrapper: this.$components_wrapper,
			pos_profile: this.settings,
			events: {
				get_frm: () => this.frm,

				process_return: (name) => this.return_sales_order(name),
				edit_order: (name) => this.edit_draft_order(name),
				delete_order: (name) => {
					frappe.model.delete_doc(this.frm.doc.doctype, name, () => {
						this.recent_order_list.refresh_list();
					});
				},
				new_order: () => {
					frappe.run_serially([
						() => frappe.dom.freeze(),
						() => this.make_new_invoice(),
						() => this.item_selector.toggle_component(true),
						() => frappe.dom.unfreeze(),
					]);
				}
			}
		})
	}

	// Return of a submitted POSNext order: a Credit Note against the Sales
	// Invoice made from it (the old code tried to make a "Sales Invoice" return
	// from the Sales Order name, which always failed).
	async return_sales_order(name) {
		const { message: invoices = [] } = await frappe.call({
			method: "posnext.posnext.page.posnext.point_of_sale.get_invoices_for_return",
			args: { sales_order: name },
			freeze: true,
		});
		const open_credit_note = (invoice) => frappe.model.open_mapped_doc({
			method: "erpnext.accounts.doctype.sales_invoice.sales_invoice.make_sales_return",
			source_name: invoice,
		});

		if (!invoices.length) {
			frappe.msgprint({
				title: __("Nothing to Return"),
				indicator: "orange",
				message: __("Sales Order {0} has no submitted Sales Invoice yet, so there is nothing to return.", [name.bold()]),
			});
			return;
		}
		if (invoices.length === 1) {
			return open_credit_note(invoices[0].name);
		}
		const d = new frappe.ui.Dialog({
			title: __("Return against which invoice?"),
			fields: [{
				fieldname: "invoice", fieldtype: "Select", label: __("Sales Invoice"), reqd: 1,
				options: invoices.map(inv => ({
					value: inv.name,
					label: `${inv.name} · ${frappe.datetime.str_to_user(inv.posting_date)} · ${format_currency(inv.grand_total)}`,
				})),
				default: invoices[0].name,
			}],
			primary_action_label: __("Make Credit Note"),
			primary_action: ({ invoice }) => { d.hide(); open_credit_note(invoice); },
		});
		d.show();
	}

	// Load a draft Sales Order from Recent Orders into the cart, so its items,
	// qty, rate etc. can be changed and it can be saved again or checked out.
	async edit_draft_order(name) {
		frappe.dom.freeze(__("Loading {0}...", [name]));
		try {
			// always load the latest saved version of the order
			if (locals["Sales Order"] && locals["Sales Order"][name]) {
				frappe.model.remove_from_locals("Sales Order", name);
			}
			const doc = await frappe.model.with_doc("Sales Order", name);
			if (!doc || doc.docstatus !== 0) {
				frappe.throw(__("Only draft orders can be edited in the cart."));
			}

			this.recent_order_list.toggle_component(false);
			this.order_summary.toggle_component(false);
			this.payment.toggle_component(false);
			this.item_details.toggle_component(false);

			// (the old code also called reset_mode_of_payments, a POS Invoice
			// method that Sales Order does not have, so the cart never loaded)
			this.frm.refresh(name);
			this.frm.doc.custom_is_posnext = 1;

			// show the order's VAT type in the selector without re-applying taxes
			const vat_type = this.frm.doc.custom_type;
			if (this.item_selector && this.item_selector.vat_type_field && in_list(["Shop Sales", "Export Sales"], vat_type)) {
				this.item_selector.vat_type = vat_type;
				this.item_selector.vat_type_field.set_input(vat_type);
			}

			this.cart.load_invoice();
			this.item_selector.toggle_component(true);
		} finally {
			frappe.dom.unfreeze();
		}
	}

	toggle_recent_order_list(show) {
		this.toggle_components(!show);
		this.recent_order_list.toggle_component(show);
		this.order_summary.toggle_component(show);
	}

	toggle_components(show) {
		this.cart.toggle_component(show);
		this.item_selector.toggle_component(show);

		// do not show item details or payment if recent order is toggled off
		!show ? (this.item_details.toggle_component(false) || this.payment.toggle_component(false)) : '';
	}


	make_new_invoice(from_held = false) {
		frappe.dom.freeze();
		return frappe.run_serially([
			() => this.make_sales_invoice_frm(),
			() => this.set_pos_profile_data(),
			() => this.set_pos_profile_status(),
			() => this.cart.load_invoice(),
			// Always try UI resets
			() => {
				try {
					// UI reset: ensure only first step is visible
					this.item_selector.toggle_component(true);
					this.payment.toggle_component(false);
					this.ordersummary.toggle_component(false);
					this.item_details.toggle_component(false);
				} catch (err) {
					// Console log for debugging
					console.error('POS UI reset error:', err);
				}
			}
		]).finally(() => {
			frappe.dom.unfreeze();
			// As extra safety, remove any stuck #freeze overlays if still present
			setTimeout(() => {
				$('#freeze, .modal-backdrop, #freeze.in').remove();
				$('body').css('opacity', 1);
			}, 200);
		});
	}

	// make_new_invoice(from_held=false) {
	// 	if(from_held){
	// 		return frappe.run_serially([
	// 			() => frappe.dom.freeze(),
	// 			() => this.make_sales_invoice_frm(),
	// 			() => this.set_pos_profile_data(),
	// 			() => this.set_pos_profile_status(),
	// 			() => this.cart.load_invoice(),
	// 			() => frappe.dom.unfreeze(),
	// 			() => this.toggle_recent_order(),
	// 		]);
	// 	} else {
	// 		return frappe.run_serially([
	// 			() => frappe.dom.freeze(),
	// 			() => this.make_sales_invoice_frm(),
	// 			() => this.set_pos_profile_data(),
	// 			() => this.set_pos_profile_status(),
	// 			() => this.cart.load_invoice(),
	// 			() => frappe.dom.unfreeze(),
	// 		]);
	// 	}

	// }

	make_sales_invoice_frm() {
		const doctype = 'Sales Order';
		return new Promise(resolve => {
			if (this.frm) {
				this.frm = this.get_new_frm(this.frm);
				this.frm.doc.items = [];
				this.frm.doc.taxes = [];
				this.frm.doc.custom_is_posnext = 1;
				this.frm.doc.set_warehouse = this.settings.warehouse
				this.frm.doc.transaction_date = frappe.datetime.get_today();
				this.frm.doc.delivery_date = frappe.datetime.get_today();
				// Set default custom_type from VAT type if available
				if (this.item_selector && this.item_selector.vat_type) {
					this.frm.doc.custom_type = this.item_selector.vat_type;
				}
				resolve();
			} else {
				frappe.model.with_doctype(doctype, () => {
					this.frm = this.get_new_frm();
					this.frm.doc.items = [];
					this.frm.doc.taxes = [];
					this.frm.doc.custom_is_posnext = 1;
					this.frm.doc.set_warehouse = this.settings.warehouse
					this.frm.doc.transaction_date = frappe.datetime.get_today();
					this.frm.doc.delivery_date = frappe.datetime.get_today();
					// Set default custom_type from VAT type if available
					if (this.item_selector && this.item_selector.vat_type) {
						this.frm.doc.custom_type = this.item_selector.vat_type;
					}
					resolve();
				});
			}
		});
	}

	get_new_frm(_frm) {
		const doctype = 'Sales Order';
		const page = $('<div>');
		const frm = _frm || new frappe.ui.form.Form(doctype, page, false);
		const name = frappe.model.make_new_doc_and_get_name(doctype, true);
		frm.refresh(name);
		frm.doc.custom_is_posnext = 1;

		return frm;
	}

	async make_return_invoice(doc) {
		frappe.dom.freeze();
		this.frm = this.get_new_frm(this.frm);
		this.frm.doc.items = [];
		return frappe.call({
			method: "posnext.posnext.page.posnext.point_of_sale.make_sales_return",
			args: {
				'source_name': doc.name,
				'target_doc': this.frm.doc
			},
			callback: (r) => {
				// console.log(r.message)
				frappe.model.sync(r.message);
				frappe.get_doc(r.message.doctype, r.message.name).__run_link_triggers = false;
				this.set_pos_profile_data().then(() => {
					frappe.dom.unfreeze();
				});
			}
		});
	}

	set_pos_profile_data() {
		if (this.company && !this.frm.doc.company) this.frm.doc.company = this.company;
		if ((this.pos_profile && !this.frm.doc.pos_profile) | (this.frm.doc.is_return && this.pos_profile != this.frm.doc.pos_profile)) {
			this.frm.doc.pos_profile = this.pos_profile;
		}

		if (!this.frm.doc.company) return;

		// set_pos_data (sales_order.js) also applies the VAT type chosen in the
		// item selector, so no separate update_vat_on_sales_order call is needed.
		return this.frm.trigger("set_pos_data");
	}

	set_pos_profile_status() {
		this.page.set_indicator(this.pos_profile, "blue");
	}

	async on_cart_update(args) {
		// frappe.dom.freeze();
		console.log("Updating Cart")
		let item_row = undefined;
		try {
			let { field, value, item } = args;
			item_row = this.get_item_from_frm(item);
			const item_row_exists = !$.isEmptyObject(item_row);

			const from_selector = field === 'qty' && value === "+1";
			if (from_selector)
				value = flt(item_row.stock_qty) + flt(value);

			if (item_row_exists) {
				if (field === 'qty')
					value = flt(value);

				if (['qty', 'conversion_factor'].includes(field) && value > 0 && !this.allow_negative_stock) {
					const qty_needed = field === 'qty' ? value * item_row.conversion_factor : item_row.qty * value;
					// await this.check_stock_availability(item_row, qty_needed, this.frm.doc.set_warehouse);
				}

			if (this.is_current_item_being_edited(item_row) || from_selector) {
				await frappe.model.set_value(item_row.doctype, item_row.name, field, value)
				this.update_cart_html(item_row);
			}

			} else {
				if (!this.frm.doc.customer && !this.settings.custom_mobile_number_based_customer) {
					return this.raise_customer_selection_alert();
				}
				frappe.flags.ignore_company_party_validation = true
				const { item_code, batch_no, serial_no, rate, uom, valuation_rate, custom_item_uoms, custom_logical_rack } = item;
				if (!item_code)
					return;

				if (this.settings.custom_product_bundle) {
					const product_bundle = await this.get_product_bundle(item_code);
					if (product_bundle && Array.isArray(product_bundle.items)) {
						const bundle_items = product_bundle.items.map(bundle_item => ({
							item_code: bundle_item.item_code,
							qty: bundle_item.qty * value,
							rate: bundle_item.rate,
							uom: bundle_item.uom,
							custom_bundle_id: product_bundle.name
						}));

						for (const bundle_item of bundle_items) {
							const bundle_item_row = this.frm.add_child('items', bundle_item);
							await this.trigger_new_item_events(bundle_item_row);
						}

						this.update_cart_html();
						return;
					}
				}

				const new_item = { item_code, batch_no, rate, uom, [field]: value };
				if (value) {
					new_item['qty'] = value
				}
				if (serial_no) {
					await this.check_serial_no_availablilty(item_code, this.frm.doc.set_warehouse, serial_no);
					new_item['serial_no'] = serial_no;
				}

				if (field === 'serial_no')
					new_item['qty'] = value.split(`\n`).length || 0;
				item_row = this.frm.add_child('items', new_item);

			await this.trigger_new_item_events(item_row);
			// item_row['rate'] = rate
			// item_row['valuation_rate'] = valuation_rate;
			// item_row['custom_valuation_rate'] = valuation_rate;
			item_row['custom_item_uoms'] = custom_item_uoms;
			item_row['custom_logical_rack'] = custom_logical_rack;
			this.update_cart_html(item_row);
			if (this.item_details.$component.is(':visible'))
				this.edit_item_details_of(item_row);

				if (this.check_serial_batch_selection_needed(item_row) && !this.item_details.$component.is(':visible'))
					this.edit_item_details_of(item_row);
			}

	} catch (error) {
		console.log(error);
	} finally {
		// frappe.dom.unfreeze();

		var total_incoming_rate = 0
		this.frm.doc.items.forEach(item => {
			total_incoming_rate += (parseFloat(item.valuation_rate) * item.qty)
		});
		this.item_selector.update_total_incoming_rate(total_incoming_rate)
		
		// Always update totals section after cart changes
		if (this.cart) {
			this.cart.update_totals_section(this.frm);
		}

		return item_row; // eslint-disable-line no-unsafe-finally
	}
}

	raise_customer_selection_alert() {
		frappe.dom.unfreeze();
		frappe.show_alert({
			message: __('You must select a customer before adding an item.'),
			indicator: 'orange'
		});
		frappe.utils.play_sound("error");
	}
	async get_product_bundle(item_code) {
		const response = await frappe.call({
			method: "posnext.doc_events.item.get_product_bundle_with_items",
			args: {
				item_code: item_code
			}
		});
		return response.message;
	}

	get_item_from_frm({ name, item_code, batch_no, uom, rate }) {
		let item_row = null;

		if (name) {
			item_row = this.frm.doc.items.find(i => i.name == name);
		} else {
			// if item is clicked twice from item selector
			// then "item_code, batch_no, uom, rate" will help in getting the exact item
			// to increase the qty by one
			for (var i = 0; i < cur_frm.doc.items.length; i += 1) {
				const has_batch_no = (batch_no !== 'null' && batch_no !== null);
				const batch_no_check = this.settings.custom_allow_add_new_items_on_new_line
					? (has_batch_no && cur_frm.doc.items[i].batch_no === batch_no)
					: true;

				if (
					cur_frm.doc.items[i].item_code === item_code &&
					cur_frm.doc.items[i].uom === uom &&
					parseFloat(cur_frm.doc.items[i].rate) === parseFloat(rate) &&
					batch_no_check
				) {
					item_row = cur_frm.doc.items[i];
					break;
				}
			}
			console.log(item_row);
		}
		return item_row || {};
	}


	edit_item_details_of(item_row) {
		this.item_details.toggle_item_details_section(item_row);
	}

	is_current_item_being_edited(item_row) {
		return item_row.name == this.item_details.current_item.name;
	}

	update_cart_html(item_row, remove_item) {
		this.cart.update_item_html(item_row, remove_item);

		this.cart.update_totals_section(this.frm);

	}

	check_serial_batch_selection_needed(item_row) {
		// right now item details is shown for every type of item.
		// if item details is not shown for every item then this fn will be needed
		const serialized = item_row.has_serial_no;
		const batched = item_row.has_batch_no;
		const no_serial_selected = !item_row.serial_no;
		const no_batch_selected = !item_row.batch_no;

		if ((serialized && no_serial_selected) || (batched && no_batch_selected) ||
			(serialized && batched && (no_batch_selected || no_serial_selected))) {
			return true;
		}
		return false;
	}

	async trigger_new_item_events(item_row) {
		await this.frm.script_manager.trigger('item_code', item_row.doctype, item_row.name);
		await this.frm.script_manager.trigger('qty', item_row.doctype, item_row.name);
		await this.frm.script_manager.trigger('discount_percentage', item_row.doctype, item_row.name);
	}

	async check_stock_availability(item_row, qty_needed, warehouse) {
		const resp = (await this.get_available_stock(item_row.item_code, warehouse)).message;
		const available_qty = resp[0];
		const is_stock_item = resp[1];

		frappe.dom.unfreeze();
		const bold_uom = item_row.uom.bold();
		const bold_item_code = item_row.item_code.bold();
		const bold_warehouse = warehouse.bold();
		const bold_available_qty = available_qty.toString().bold()
		if (!(available_qty > 0)) {
			if (is_stock_item) {
				frappe.model.clear_doc(item_row.doctype, item_row.name);
				frappe.throw({
					title: __("Not Available"),
					message: __('Item Code: {0} is not available under warehouse {1}.', [bold_item_code, bold_warehouse])
				});
			} else {
				return;
			}
		} else if (is_stock_item && available_qty < qty_needed) {
			frappe.throw({
				message: __('Stock quantity not enough for Item Code: {0} under warehouse {1}. Available quantity {2} {3}.', [bold_item_code, bold_warehouse, bold_available_qty, bold_uom]),
				indicator: 'orange'
			});
			frappe.utils.play_sound("error");
		}
		frappe.dom.freeze();
	}

	async check_serial_no_availablilty(item_code, warehouse, serial_no) {
		const method = "erpnext.stock.doctype.serial_no.serial_no.get_pos_reserved_serial_nos";
		const args = { filters: { item_code, warehouse } }
		const res = await frappe.call({ method, args });

		if (res.message.includes(serial_no)) {
			frappe.throw({
				title: __("Not Available"),
				message: __('Serial No: {0} has already been transacted into another Sales Invoice.', [serial_no.bold()])
			});
		}
	}

	get_available_stock(item_code, warehouse) {
		const me = this;
		return frappe.call({
			method: "erpnext.accounts.doctype.pos_invoice.pos_invoice.get_stock_availability",
			args: {
				'item_code': item_code,
				'warehouse': warehouse,
			},
			callback(res) {
				if (!me.item_stock_map[item_code])
					me.item_stock_map[item_code] = {};
				me.item_stock_map[item_code][warehouse] = res.message;
			}
		});
	}

	update_item_field(value, field_or_action) {
		if (field_or_action === 'checkout') {
			this.item_details.toggle_item_details_section(null);
		} else if (field_or_action === 'remove') {
			this.remove_item_from_cart();
		} else {
			const field_control = this.item_details[`${field_or_action}_control`];
			if (!field_control) return;
			field_control.set_focus();
			value != "" && field_control.set_value(value);
		}
	}

	remove_item_from_cart() {
		frappe.dom.freeze();
		const { doctype, name, current_item } = this.item_details;
		return frappe.model.set_value(doctype, name, 'qty', 0)
			.then(() => {
				frappe.model.clear_doc(doctype, name);
				this.update_cart_html(current_item, true);
				this.item_details.toggle_item_details_section(null);
				frappe.dom.unfreeze();

				var total_incoming_rate = 0
				this.frm.doc.items.forEach(item => {
					total_incoming_rate += (parseFloat(item.valuation_rate) * item.qty)
				});
				this.item_selector.update_total_incoming_rate(total_incoming_rate)
			})
			.catch(e => console.log(e));
	}

	async save_and_checkout() {
		if (!this.frm.doc.items || this.frm.doc.items.length === 0) {
			frappe.show_alert({
				message: __('Please add items to cart before checkout.'),
				indicator: 'red'
			});
			frappe.utils.play_sound("error");
			return;
		}

		if (this.frm.is_dirty()) {
			if (this.settings.custom_add_reference_details) {
				const dialog = new frappe.ui.Dialog({
					title: __('Enter Reference Details'),
					fields: [
						{
							fieldtype: 'Data',
							label: __('Reference Number'),
							fieldname: 'reference_no',
						},
						{
							fieldtype: 'Data',
							label: __('Reference Name'),
							fieldname: 'reference_name',
						}
					],
					primary_action_label: __('Proceed to Checkout'),
					primary_action: async (values) => {
						this.frm.doc.custom_reference_no = values.reference_no;
						this.frm.doc.custom_reference_name = values.reference_name;

						const div = document.getElementById("customer-cart-container2");
						if (div) div.style.gridColumn = "";

						let save_error = false;
						await this.frm.save(null, null, null, () => save_error = true);

						dialog.hide();

						if (!save_error) {
							this.payment.checkout();
						} else {
							setTimeout(() => {
								this.cart.toggle_checkout_btn(true);
							}, 300);
						}
					}
				});
				dialog.show();
			} else {
				const div = document.getElementById("customer-cart-container2");
				if (div) div.style.gridColumn = "";

				let save_error = false;
				await this.frm.save(null, null, null, () => save_error = true);

				if (!save_error) {
					this.payment.checkout();
				} else {
					setTimeout(() => {
						this.cart.toggle_checkout_btn(true);
					}, 300);
				}
			}
		} else {
			this.payment.checkout();
		}
	}

	async submit_sales_order_directly() {
		try {
			// Save first if dirty
			if (this.frm.is_dirty()) {
				await this.frm.save();
			}

			// Get current logged-in user and set sales person
			const current_user = frappe.session.user;
			console.log("Current user:", current_user);

			// Find Sales Person with custom_user matching current user
			const sales_person_response = await frappe.call({
				method: 'frappe.client.get_list',
				args: {
					doctype: 'Sales Person',
					filters: {
						'custom_user': current_user
					},
					fields: ['name'],
					limit: 1
				}
			});

			if (sales_person_response.message && sales_person_response.message.length > 0) {
				const sales_person_name = sales_person_response.message[0].name;
				console.log("Found Sales Person:", sales_person_name);

				// Set custom_sales_person field in Sales Order
				this.frm.doc.custom_sales_person = sales_person_name;

				// Clear existing sales_team and add new entry
				this.frm.clear_table("sales_team");
				this.frm.add_child("sales_team", {
					sales_person: sales_person_name,
					allocated_percentage: 100
				});

				console.log("Sales person set in sales_team and custom_sales_person");
			} else {
				console.log("No Sales Person found for user:", current_user);
			}

			// Submit
			await this.frm.savesubmit();

			// Reload doc
			await this.frm.reload_doc();

			// IMPORTANT: Hide all components FIRST
			this.toggle_components(false);

			// IMPORTANT: Show and initialize summary component BEFORE loading data
			console.log("Showing order summary component...");
			this.order_summary.toggle_component(true);

			// Wait a bit for DOM to be ready
			await new Promise(resolve => setTimeout(resolve, 100));

			// Now load the data
			console.log("Loading summary data...");
			this.order_summary.load_summary_of(this.frm.doc, true);

			// Success message
			frappe.show_alert({
				indicator: 'green',
				message: __('Sales Order {0} created successfully', [this.frm.doc.name])
			});

		} catch (error) {
			console.error('Error submitting sales order:', error);

			if (error && error.message && !error.message.includes('Not permitted')) {
				frappe.show_alert({
					indicator: 'red',
					message: __('Error: {0}', [error.message])
				});
			}

			setTimeout(() => {
				this.cart.toggle_checkout_btn(true);
			}, 300);
		}
	}
};
