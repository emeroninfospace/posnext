// frappe.provide('posnext');
// (function() {
// 	console.log("HEREREssssssww")
//     var scriptPath = '/assets/posnext/js/pos_controller.js';
//     var scriptUrl = scriptPath + '?v=' + Date.now();
//
//     var script = document.createElement('script');
//     script.src = scriptUrl;
//
//     document.head.appendChild(script);
// })();'console.log("POSNEXT POINTSALE")
frappe.pages['posnext'].on_page_load = function(wrapper) {
	 let fullwidth = JSON.parse(localStorage.container_fullwidth || 'false');
	if(!fullwidth){
		localStorage.container_fullwidth = true;
		frappe.ui.toolbar.set_fullwidth_if_enabled();
	}
	frappe.ui.make_app_page({
		parent: wrapper,
		title: __('VAN Sales'),
		single_column: true
	});

	window.wrapper = wrapper
	// The POS code is loaded only on this page, not on every desk page
	frappe.require("posnext.bundle.js", function () {
		wrapper.pos = new posnext.PointOfSale.Controller(wrapper);
		// The controller has just built the POS; the refresh Frappe runs right
		// after on_page_load must not wipe it and build it a second time.
		wrapper.posnext_skip_next_refresh = true;
		window.cur_pos = wrapper.pos;
	});
}
frappe.pages['posnext'].refresh = function(wrapper,onscan = "",value="") {
	// still loading posnext.bundle.js: the controller builds the POS itself
	if (!wrapper.pos) return;
	if (wrapper.posnext_skip_next_refresh && !value) {
		wrapper.posnext_skip_next_refresh = false;
		return;
	}
	wrapper.posnext_skip_next_refresh = false;
	// if (document.scannerDetectionData) {
		if(!onscan){
			// onScan.js may not be loaded yet on the first open
			window.onScan && window.onScan.detachFrom(document)
		}
		wrapper.pos.wrapper.html("");
		wrapper.pos.check_opening_entry(value);
	// }
};