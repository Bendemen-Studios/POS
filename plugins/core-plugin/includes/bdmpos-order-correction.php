<?php
/**
 * Administrator-initiated POS order corrections.
 * Paid orders retain their recorded amounts, taxes, customer and payment.
 */
if ( ! defined( 'ABSPATH' ) ) { exit; }

function bdmpos_correction_error( $message, $status = 400 ) {
	return new WP_Error( 'bdmpos_order_correction', $message, array( 'status' => $status ) );
}

function bdmpos_correction_snapshot( WC_Order $order ) {
	$rows = array();
	foreach ( $order->get_items( 'line_item' ) as $item ) {
		$rows[] = array(
			'id' => $item->get_id(),
			'name' => $item->get_name(),
			'product_id' => $item->get_product_id(),
			'variation_id' => $item->get_variation_id(),
			'quantity' => $item->get_quantity(),
			'subtotal' => $item->get_subtotal(),
			'total' => $item->get_total(),
			'total_tax' => $item->get_total_tax(),
			'taxes' => $item->get_taxes(),
			'tax_class' => $item->get_tax_class(),
		);
	}
	$paid = $order->is_paid() || (bool) $order->get_date_paid() || $order->has_status( array( 'processing', 'completed' ) );
	$modified = $order->get_date_modified();
	$snapshot = array(
		'id' => $order->get_id(),
		'number' => $order->get_order_number(),
		'status' => $order->get_status(),
		'paid' => $paid,
		'total' => $order->get_total(),
		'currency' => $order->get_currency(),
		'lines' => $rows,
		'fees' => array_values( array_map( static function ( $item ) {
			return array( 'name' => $item->get_name(), 'total' => $item->get_total() );
		}, $order->get_items( 'fee' ) ) ),
	);
	$snapshot['version'] = hash( 'sha256', wp_json_encode( array( $snapshot, $modified ? $modified->getTimestamp() : 0, $order->get_customer_id(), $order->get_payment_method(), $order->get_total_refunded() ) ) );
	return $snapshot;
}

function bdmpos_correction_eligible( WC_Order $order ) {
	if ( ! $order->get_meta( '_pos_store_id', true ) ) {
		return bdmpos_correction_error( 'Alleen bestellingen uit de POS kunnen hier worden gecorrigeerd.' );
	}
	if ( ! $order->has_status( array( 'pending', 'on-hold', 'processing', 'completed' ) ) || $order->get_refunds() ) {
		return bdmpos_correction_error( 'Deze status of een bestaande terugbetaling verhindert een veilige correctie.' );
	}
	if ( $order->get_items( 'coupon' ) ) {
		return bdmpos_correction_error( 'Bestellingen met coupons moeten in WooCommerce worden gecorrigeerd.' );
	}
	return true;
}

function bdmpos_correction_money( $value ) {
	if ( ! is_string( $value ) || ! preg_match( '/^\d{1,8}(?:\.\d{1,2})?$/D', $value ) ) {
		throw new DomainException( 'Ongeldig regelbedrag. Gebruik een positief bedrag met maximaal twee decimalen.' );
	}
	return wc_format_decimal( $value, 2 );
}

function bdmpos_correction_product( $product_id, $variation_id ) {
	$product = wc_get_product( $variation_id ? $variation_id : $product_id );
	if ( ! $product || ( $variation_id ? ( ! $product->is_type( 'variation' ) || (int) $product->get_parent_id() !== $product_id ) : ! $product->is_type( 'simple' ) ) || 'trash' === $product->get_status() ) {
		throw new DomainException( 'Ongeldig product of onjuiste productvariatie: ' . $product_id . '.' );
	}
	return $product;
}

/** Use the same stock bookkeeping as the WooCommerce order editor. */
function bdmpos_correction_stock( WC_Order_Item_Product $item, $target, $adjust ) {
	if ( ! $adjust ) { return; }
	$product = $item->get_product();
	$previous = (int) $item->get_meta( '_reduced_stock', true );
	if ( ! $product || ! $product->managing_stock() ) {
		if ( $previous ) { throw new DomainException( 'De oorspronkelijke voorraad kan niet veilig worden hersteld.' ); }
		return;
	}
	if ( $previous === $target ) { return; }
	$stock_product = wc_get_product( $product->get_stock_managed_by_id() );
	if ( $target > $previous && $stock_product && ! $product->backorders_allowed() && (float) $stock_product->get_stock_quantity() < $target - $previous ) {
		throw new DomainException( 'Onvoldoende voorraad voor ' . $product->get_name() . '.' );
	}
	$result = wc_maybe_adjust_line_item_product_stock( $item, $target );
	if ( is_wp_error( $result ) || false === $result || (int) $item->get_meta( '_reduced_stock', true ) !== $target ) {
		throw new RuntimeException( 'Voorraadaanpassing mislukt voor ' . $product->get_name() . '.' );
	}
}

function bdmpos_correct_order( WP_REST_Request $request ) {
	$id = absint( $request->get_param( 'id' ) );
	$order = wc_get_order( $id );
	if ( ! $order instanceof WC_Order ) { return bdmpos_correction_error( 'Bestelling niet gevonden.', 404 ); }
	$eligible = bdmpos_correction_eligible( $order );
	if ( 'GET' === $request->get_method() ) {
		if ( is_wp_error( $eligible ) ) { return $eligible; }
		return rest_ensure_response( array( 'success' => true, 'order' => bdmpos_correction_snapshot( $order ) ) );
	}

	$reason = sanitize_text_field( (string) $request->get_param( 'reason' ) );
	$actor = sanitize_text_field( (string) $request->get_param( 'actor' ) );
	$version = (string) $request->get_param( 'version' );
	$request_id = (string) $request->get_param( 'request_id' );
	$rows = $request->get_param( 'lines' );
	if ( '' === $actor || '' === $reason || strlen( $reason ) > 500 || ! preg_match( '/^[a-f0-9]{64}$/D', $version ) || ! preg_match( '/^[a-f0-9]{64}$/D', $request_id ) || ! is_array( $rows ) || ! count( $rows ) || count( $rows ) > 200 ) {
		return bdmpos_correction_error( 'Reden, versie en minimaal één geldige productregel zijn verplicht.' );
	}
	$digest = hash( 'sha256', wp_json_encode( array( $version, $actor, $reason, $rows ) ) );
	$meta_key = '_bdmpos_correction_' . $request_id;

	// Serialize POS corrections for this order, including delayed queue retries.
	global $wpdb;
	$lock = 'bdmpos-correct-' . get_current_blog_id() . '-' . $id;
	if ( '1' !== (string) $wpdb->get_var( $wpdb->prepare( 'SELECT GET_LOCK(%s, 0)', $lock ) ) ) {
		return bdmpos_correction_error( 'Deze bestelling wordt al gecorrigeerd. Probeer dezelfde correctie opnieuw.', 409 );
	}
	$transaction = false;
	try {
		$order = wc_get_order( $id );
		if ( ! $order instanceof WC_Order ) { return bdmpos_correction_error( 'Bestelling niet gevonden.', 404 ); }
		$previous = $order->get_meta( $meta_key, true );
		if ( $previous ) {
			if ( ! hash_equals( (string) $previous, $digest ) ) { return bdmpos_correction_error( 'Correctie-ID is al gebruikt.', 409 ); }
			return rest_ensure_response( array( 'success' => true, 'replayed' => true, 'order' => bdmpos_correction_snapshot( $order ) ) );
		}
		$eligible = bdmpos_correction_eligible( $order );
		if ( is_wp_error( $eligible ) ) { return $eligible; }
		$before = bdmpos_correction_snapshot( $order );
		if ( ! hash_equals( $before['version'], $version ) ) {
			return bdmpos_correction_error( 'De bestelling is ondertussen gewijzigd. Open de bestelling opnieuw.', 409 );
		}
		$paid = $before['paid'];
		$existing = $order->get_items( 'line_item' );
		$plans = array();
		$seen = array();
		foreach ( $rows as $row ) {
			if ( ! is_array( $row ) ) { throw new DomainException( 'Ongeldige productregel.' ); }
			foreach ( array( 'id', 'product_id', 'variation_id', 'quantity' ) as $field ) {
				if ( ! isset( $row[ $field ] ) || ! is_int( $row[ $field ] ) || $row[ $field ] < 0 ) { throw new DomainException( 'Ongeldig productnummer of aantal.' ); }
			}
			$item_id = $row['id'];
			$qty = $row['quantity'];
			if ( $qty < 1 || $qty > 10000 || ! $row['product_id'] || ( $item_id && ( ! isset( $existing[ $item_id ] ) || isset( $seen[ $item_id ] ) ) ) ) {
				throw new DomainException( 'Ongeldig of dubbel artikel in de correctie.' );
			}
			$old = $item_id ? $existing[ $item_id ] : null;
			if ( $item_id ) { $seen[ $item_id ] = true; }
			$replace = ! $old || (int) $old->get_product_id() !== $row['product_id'] || (int) $old->get_variation_id() !== $row['variation_id'];
			$amount = bdmpos_correction_money( $row['total'] ?? null );
			$product = $replace ? bdmpos_correction_product( $row['product_id'], $row['variation_id'] ) : null;
			if ( $paid ) {
				if ( ! $old || $amount !== wc_format_decimal( $old->get_total(), 2 ) ) { throw new DomainException( 'Bij een betaalde bestelling moeten de oorspronkelijke regelbedragen behouden blijven.' ); }
				if ( $replace ) {
					$old_product = $old->get_product();
					if ( ! $old_product || $product->get_tax_class() !== $old->get_tax_class() || $product->get_tax_status() !== $old_product->get_tax_status() ) {
						throw new DomainException( 'Een betaald artikel mag alleen worden vervangen door een artikel met dezelfde btw-klasse en btw-status.' );
					}
				}
			}
			$plans[] = array( 'old' => $old, 'product' => $product, 'replace' => $replace, 'quantity' => $qty, 'total' => $amount );
		}
		if ( $paid && count( $seen ) !== count( $existing ) ) { throw new DomainException( 'Bij een betaalde bestelling kunnen regels niet worden toegevoegd of verwijderd.' ); }
		if ( ! $paid && ( $order->get_meta( '_bdm_points_redeemed', true ) || $order->get_meta( '_wc_points_redeemed', true ) ) ) {
			throw new DomainException( 'Een onbetaalde bestelling met ingewisselde punten moet in WooCommerce worden gecorrigeerd.' );
		}
		$stock_reduced = $paid || $order->has_status( 'on-hold' ) || WC_Data_Store::load( 'order' )->get_stock_reduced( $id );
		$changed = count( $seen ) !== count( $existing );
		foreach ( $plans as $plan ) {
			$old = $plan['old'];
			if ( $plan['replace'] || (int) $old->get_quantity() !== $plan['quantity'] || wc_format_decimal( $old->get_total(), 2 ) !== $plan['total'] ) { $changed = true; }
		}
		if ( ! $changed ) { throw new DomainException( 'Er zijn geen wijzigingen ingevuld.' ); }

		// All request validation precedes writes. Transaction covers WooCommerce
		// order/item, stock and audit writes on transactional database tables.
		require_once WC_ABSPATH . 'includes/admin/wc-admin-functions.php';
		if ( false === $wpdb->query( 'START TRANSACTION' ) ) { throw new RuntimeException( 'Database-transactie kon niet worden gestart.' ); }
		$transaction = true;
		foreach ( $existing as $item_id => $item ) {
			if ( ! isset( $seen[ $item_id ] ) ) {
				bdmpos_correction_stock( $item, 0, $stock_reduced );
				$order->remove_item( $item_id );
			}
		}
		foreach ( $plans as $plan ) {
			$old = $plan['old'];
			$qty = $plan['quantity'];
			if ( $plan['replace'] ) {
				$item = new WC_Order_Item_Product();
				$item->set_product( $plan['product'] );
				if ( $plan['product']->is_type( 'variation' ) ) { $item->set_variation( $plan['product']->get_variation_attributes() ); }
				if ( $old ) {
					bdmpos_correction_stock( $old, 0, $stock_reduced );
					$order->remove_item( $old->get_id() );
				}
				$item->set_quantity( $qty );
				$item->set_subtotal( $paid ? $old->get_subtotal() : $plan['total'] );
				$item->set_total( $paid ? $old->get_total() : $plan['total'] );
				if ( $paid ) { $item->set_taxes( $old->get_taxes() ); }
				$order->add_item( $item );
				$item->set_order_id( $id );
				$item->save();
				bdmpos_correction_stock( $item, $qty, $stock_reduced );
			} else {
				$qty_changed = (int) $old->get_quantity() !== $qty;
				$amount_changed = wc_format_decimal( $old->get_total(), 2 ) !== $plan['total'];
				if ( ! $qty_changed && ! $amount_changed ) { continue; }
				$old->set_quantity( $qty );
				if ( ! $paid && $amount_changed ) {
					$old->set_subtotal( $plan['total'] );
					$old->set_total( $plan['total'] );
				}
				$old->save();
				if ( $qty_changed ) { bdmpos_correction_stock( $old, $qty, $stock_reduced ); }
			}
		}
		if ( ! $paid ) { $order->calculate_totals( true ); }
		$order->update_meta_data( $meta_key, $digest );
		$order->save();
		$after = bdmpos_correction_snapshot( $order );
		if ( $paid && wc_format_decimal( $before['total'], 2 ) !== wc_format_decimal( $after['total'], 2 ) ) {
			throw new RuntimeException( 'Het betaalde bedrag zou wijzigen; correctie afgebroken.' );
		}
		$describe = static function ( $snapshot ) {
			return implode( '; ', array_map( static function ( $line ) {
				return sprintf( '%s (#%d/%d) × %s, %s excl. btw', $line['name'], $line['product_id'], $line['variation_id'], $line['quantity'], $line['total'] );
			}, $snapshot['lines'] ) );
		};
		$note = sprintf( "POS-correctie door %s. Reden: %s\nVoor: %s\nNa: %s\nTotaal: %s → %s %s", $actor, $reason, $describe( $before ), $describe( $after ), $before['total'], $after['total'], $after['currency'] );
		if ( ! $order->add_order_note( $note, false, false ) ) { throw new RuntimeException( 'Correctielog kon niet worden opgeslagen.' ); }
		if ( false === $wpdb->query( 'COMMIT' ) ) { throw new RuntimeException( 'Database-transactie kon niet worden bevestigd.' ); }
		$transaction = false;
		return rest_ensure_response( array( 'success' => true, 'order' => $after ) );
	} catch ( DomainException $error ) {
		return bdmpos_correction_error( $error->getMessage() );
	} catch ( Throwable $error ) {
		error_log( '[BDM POS correction] Order ' . $id . ': ' . $error->getMessage() );
		return bdmpos_correction_error( 'Correctie mislukt of resultaat onzeker. Controleer de bestelling voordat je opnieuw probeert.', 500 );
	} finally {
		if ( $transaction ) { $wpdb->query( 'ROLLBACK' ); }
		$wpdb->get_var( $wpdb->prepare( 'SELECT RELEASE_LOCK(%s)', $lock ) );
	}
}
