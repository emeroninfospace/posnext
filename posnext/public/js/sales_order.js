// Copyright (c) 2025, Emeron and contributors
// For license information, please see license.txt

// POSNext: POS Profile docs and tax template rows are fetched once per
// browser session and reused for every new order, instead of several server
// calls each time an order is started.
frappe.provide("posnext.cache");
posnext.cache.pos_profiles = posnext.cache.pos_profiles || {};
posnext.cache.tax_rows = posnext.cache.tax_rows || {};

function posnext_get_pos_profile(name) {
    if (!posnext.cache.pos_profiles[name]) {
        posnext.cache.pos_profiles[name] = frappe.db.get_doc('POS Profile', name).catch((e) => {
            delete posnext.cache.pos_profiles[name];
            throw e;
        });
    }
    return posnext.cache.pos_profiles[name];
}

function posnext_get_tax_rows(template) {
    if (!posnext.cache.tax_rows[template]) {
        posnext.cache.tax_rows[template] = frappe.call({
            method: 'erpnext.controllers.accounts_controller.get_taxes_and_charges',
            args: {
                master_doctype: 'Sales Taxes and Charges Template',
                master_name: template,
            },
        }).then((r) => r.message || []).catch((e) => {
            delete posnext.cache.tax_rows[template];
            throw e;
        });
    }
    return posnext.cache.tax_rows[template];
}

function posnext_current_vat_type() {
    return window.cur_pos && window.cur_pos.item_selector && window.cur_pos.item_selector.vat_type
        ? window.cur_pos.item_selector.vat_type
        : 'Shop Sales';
}

function posnext_set_tax_rows(frm, template) {
    return posnext_get_tax_rows(template).then((rows) => {
        // the VAT type may have changed while the rows were loading
        if (frm.doc.taxes_and_charges !== template) return;
        frm.clear_table('taxes');
        rows.forEach((tax) => Object.assign(frm.add_child('taxes'), tax));
        frm.refresh_field('taxes');
        frm.cscript.calculate_taxes_and_totals();
    });
}

// Apply the VAT type chosen in the POS (Shop Sales = POS Profile tax template,
// Export Sales = no tax). Does nothing when the order already has it.
function posnext_apply_vat(frm, pos_profile) {
    const vat_type = posnext_current_vat_type();

    if (frm.doc.custom_type !== vat_type) {
        frm.doc.custom_type = vat_type;
        frm.refresh_field('custom_type');
    }

    if (vat_type === 'Shop Sales' && pos_profile.taxes_and_charges) {
        const template = pos_profile.taxes_and_charges;
        if (frm.doc.taxes_and_charges === template && (frm.doc.taxes || []).length) {
            return Promise.resolve();
        }
        // set directly: set_value would also make ERPNext fetch the same rows again
        frm.doc.taxes_and_charges = template;
        frm.refresh_field('taxes_and_charges');
        return posnext_set_tax_rows(frm, template);
    }

    if (vat_type === 'Export Sales') {
        frm.doc.taxes_and_charges = '';
        frm.refresh_field('taxes_and_charges');
        frm.clear_table('taxes');
        frm.refresh_field('taxes');
        if (frm.cscript && frm.cscript.calculate_taxes_and_totals) {
            frm.cscript.calculate_taxes_and_totals();
        }
    }
    return Promise.resolve();
}

frappe.ui.form.on('Sales Order', {
    refresh(frm) {
        // Add WhatsApp button for POS orders
        if (frm.doc.docstatus === 1 && frm.doc.is_pos) {
            frm.add_custom_button(__('Send via WhatsApp'), function () {
                send_receipt_whatsapp(frm);
            }, __('Actions'));
        }
    },

    set_pos_data(frm) {
        // Load POS Profile data including taxes
        if (!frm.doc.pos_profile) return;

        return posnext_get_pos_profile(frm.doc.pos_profile).then((pos_profile) => {
            if (pos_profile.selling_price_list && !frm.doc.selling_price_list) {
                frm.set_value('selling_price_list', pos_profile.selling_price_list);
            }
            if (pos_profile.warehouse && !frm.doc.set_warehouse) {
                frm.set_value('set_warehouse', pos_profile.warehouse);
            }
            if (pos_profile.currency && !frm.doc.currency) {
                frm.set_value('currency', pos_profile.currency);
            }
            return posnext_apply_vat(frm, pos_profile);
        });
    },

    // Called by the POS when the VAT type (Shop / Export Sales) is changed
    posnext_apply_vat(frm) {
        if (!frm.doc.pos_profile) return;
        return posnext_get_pos_profile(frm.doc.pos_profile).then((pos_profile) => posnext_apply_vat(frm, pos_profile));
    },

    pos_profile(frm) {
        // When POS Profile changes, load the data
        return frm.trigger('set_pos_data');
    },

    taxes_and_charges(frm) {
        // ERPNext already loads the tax rows on normal Sales Order forms;
        // only POSNext orders need them loaded here (from the cache).
        if (frm.doc.custom_is_posnext && frm.doc.taxes_and_charges) {
            return posnext_set_tax_rows(frm, frm.doc.taxes_and_charges);
        }
    }
});

function send_receipt_whatsapp(frm) {
    frappe.db.get_value('Customer', frm.doc.customer, 'mobile_no', (r) => {
        if (r && r.mobile_no) {
            show_whatsapp_dialog(frm, r.mobile_no);
        } else {
            frappe.msgprint(__('Please add mobile number for customer'));
        }
    });
}

function show_whatsapp_dialog(frm, mobile) {
    let dialog = new frappe.ui.Dialog({
        title: __('Send Receipt via WhatsApp'),
        fields: [
            {
                fieldname: 'mobile_number',
                label: __('WhatsApp Number'),
                fieldtype: 'Data',
                reqd: 1,
                default: mobile
            },
            {
                fieldname: 'message',
                label: __('Message'),
                fieldtype: 'Small Text',
                default: get_default_message(frm),
                reqd: 1
            }
        ],
        primary_action_label: __('Send'),
        primary_action: function (values) {
            send_via_whatsapp(frm, values, dialog);
        }
    });

    dialog.show();
}

function get_default_message(frm) {
    return `Hello ${frm.doc.customer_name},

Thank you for your order at ${frm.doc.company}!

Order Number: ${frm.doc.name}
Amount: ${format_currency(frm.doc.grand_total, frm.doc.currency)}

We appreciate your business!`;
}

function send_via_whatsapp(frm, values, dialog) {
    let mobile = values.mobile_number.replace(/[^0-9]/g, '');
    let message = values.message;

    let site_url = window.location.origin;
    let receipt_url = site_url + '/printview?doctype=Sales%20Order&name=' + frm.doc.name;
    receipt_url += '&format=Standard&no_letterhead=0';

    message += `\n\nView Receipt: ${receipt_url}`;

    let encoded_message = encodeURIComponent(message);
    let whatsapp_url;

    if (/Android|iPhone|iPad/i.test(navigator.userAgent)) {
        whatsapp_url = `https://api.whatsapp.com/send?phone=${mobile}&text=${encoded_message}`;
    } else {
        whatsapp_url = `https://web.whatsapp.com/send?phone=${mobile}&text=${encoded_message}`;
    }

    window.open(whatsapp_url, '_blank');

    frappe.show_alert({
        message: __('Opening WhatsApp...'),
        indicator: 'green'
    }, 3);

    dialog.hide();
}