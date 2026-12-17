<?php
/**
 * Administrator-initiated POS order corrections.
 * Correct completed sales in place while preserving the original payment record.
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
		'customer_id' => (int) $order->get_customer_id(),
		'points_earned' => bdmpos_correction_earned( $order ),
		'points_redeemed' => bdmpos_correction_redeemed( $order ),
		'original_total' => $order->get_meta( '_bdmpos_original_sale_total', true ),
		'payment_method' => $order->get_payment_method(),
		'payment_method_title' => $order->get_payment_method_title(),
		'original_payment' => $order->get_meta( '_bdmpos_original_payment', true ),
		'lines' => $rows,
		'fees' => array_values( array_map( static function ( $item ) {
			return array( 'id' => $item->get_id(), 'name' => $item->get_name(), 'total' => $item->get_total(), 'amount' => $item->get_amount(), 'tax_status' => $item->get_tax_status(), 'tax_class' => $item->get_tax_class() );
		}, $order->get_items( 'fee' ) ) ),
	);
	$snapshot['version'] = hash( 'sha256', wp_json_encode( array( $snapshot, $modified ? $modified->getTimestamp() : 0, $order->get_customer_id(), $order->get_payment_method(), $order->get_total_refunded() ) ) );
	return $snapshot;
}

function bdmpos_is_pos_purchase( WC_Order $order ) {
	$marked = static function ( $key ) use ( $order ) {
		$value = $order->get_meta( $key, true );
		return true === $value || in_array( strtolower( (string) $value ), array( 'true', 'yes', '1' ), true );
	};
	return $marked( '_pos_direct_checkout' ) || $marked( '_pos_offline_synced' ) ||
		$marked( '_created_via_bendemen_pos' ) ||
		( $order->get_meta( '_pos_store_id', true ) && ( $order->get_meta( '_pos_cashier_id', true ) || $order->get_meta( '_pos_payment_type', true ) ) ) ||
		in_array( strtolower( $order->get_created_via() ), array( 'pos', 'bendemen-pos', 'bdmpos' ), true );
}

function bdmpos_correction_eligible( WC_Order $order ) {
	if ( ! bdmpos_is_pos_purchase( $order ) ) {
		return bdmpos_correction_error( 'Alleen bestellingen uit de POS kunnen hier worden gecorrigeerd.' );
	}
	if ( ! $order->has_status( 'completed' ) || $order->get_refunds() ) {
		return bdmpos_correction_error( 'Alleen afgeronde POS-bestellingen zonder bestaande terugbetaling kunnen worden gecorrigeerd.' );
	}
	if ( $order->get_items( 'coupon' ) ) {
		return bdmpos_correction_error( 'Bestellingen met coupons moeten in WooCommerce worden gecorrigeerd.' );
	}
	return true;
}

function bdmpos_correction_earned( WC_Order $order ) {
	return max( 0, (int) $order->get_meta( '_wc_points_earned', true ), (int) $order->get_meta( '_bdm_pos_points_awarded', true ) );
}

function bdmpos_correction_redeemed( WC_Order $order ) {
	return max( 0, (int) $order->get_meta( '_wc_points_redeemed', true ), (int) $order->get_meta( '_bdm_points_redeemed', true ) );
}

/** Existing POS rule: one point per full euro, rounding up from 51 cents. */
function bdmpos_correction_points_target( $total ) {
	$cents = max( 0, (int) round( (float) $total * 100 ) );
	return intdiv( $cents, 100 ) + ( $cents % 100 >= 51 ? 1 : 0 );
}

/** Adjust the ledger once by the net difference, retaining the two components in the audit. */
function bdmpos_correction_points( WC_Order $order, $earned_before, $redeemed_before, $redeemed_after, $request_id ) {
	$customer = (int) $order->get_customer_id();
	$earned_after = $customer ? bdmpos_correction_points_target( $order->get_total() ) : 0;
	if ( ! $customer ) {
		if ( $redeemed_after || $redeemed_before || $earned_before ) { throw new DomainException( 'Er zijn punten gekoppeld aan een bestelling zonder klant.' ); }
		return array( 'earned' => 0, 'redeemed' => 0, 'delta' => 0 );
	}
	if ( ! class_exists( 'WC_Points_Rewards_Manager' ) ) {
		throw new DomainException( 'WooCommerce Points & Rewards is niet beschikbaar; de correctie is niet uitgevoerd.' );
	}
	$delta = $earned_after - $earned_before - ( $redeemed_after - $redeemed_before );
	$details = array(
		'source' => 'bendemen-pos', 'request_id' => $request_id,
		'earned_before' => $earned_before, 'earned_after' => $earned_after,
		'redeemed_before' => $redeemed_before, 'redeemed_after' => $redeemed_after,
	);
	if ( $delta ) {
		$balance = (int) WC_Points_Rewards_Manager::get_users_points( $customer );
		// Do not consume more points than the customer has; a partial deduction
		// would silently corrupt the accounting. The administrator can reconcile it.
		if ( $delta < 0 && $balance < -$delta ) {
			throw new DomainException( 'De klant heeft onvoldoende punten om het verschil af te boeken. Corrigeer eerst het puntensaldo.' );
		}
		$result = $delta > 0
			? WC_Points_Rewards_Manager::increase_points( $customer, $delta, 'bdm-pos-order-correction', $details, $order->get_id() )
			: WC_Points_Rewards_Manager::decrease_points( $customer, -$delta, 'bdm-pos-order-correction', $details, $order->get_id() );
		if ( ! $result || (int) WC_Points_Rewards_Manager::get_users_points( $customer ) !== $balance + $delta ) {
			throw new RuntimeException( 'De puntenmutatie kon niet worden bevestigd.' );
		}
	}
	$order->update_meta_data( '_wc_points_earned', $earned_after );
	$order->update_meta_data( '_bdm_pos_points_awarded', $earned_after );
	$order->update_meta_data( '_bdm_pos_points_source', 'bendemen-pos-correction' );
	$order->update_meta_data( '_wc_points_redeemed', $redeemed_after );
	$order->update_meta_data( '_bdm_points_redeemed', $redeemed_after );
	$order->update_meta_data( '_bdm_points_source', 'woocommerce-points-and-rewards' );
	return array( 'earned' => $earned_after, 'redeemed' => $redeemed_after, 'delta' => $delta );
}

function bdmpos_correction_money( $value, $signed = false ) {
	if ( ! is_string( $value ) || ! preg_match( $signed ? '/^-?\d{1,8}(?:\.\d{1,2})?$/D' : '/^\d{1,8}(?:\.\d{1,2})?$/D', $value ) ) {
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
	// A historical correction records an actual sale, even if stock becomes negative.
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
		$product_id = absint( $request->get_param( 'product_id' ) );
		if ( $product_id ) {
			try {
				$product = bdmpos_correction_product( $product_id, absint( $request->get_param( 'variation_id' ) ) );
				if ( '' === $product->get_price() ) { return bdmpos_correction_error( 'Dit product heeft geen standaardprijs.' ); }
				return rest_ensure_response( array( 'success' => true, 'product' => array( 'id' => $product_id, 'variation_id' => absint( $request->get_param( 'variation_id' ) ), 'unit_price_ex_tax' => wc_format_decimal( wc_get_price_excluding_tax( $product ), 6 ) ) ) );
			} catch ( DomainException $error ) { return bdmpos_correction_error( $error->getMessage() ); }
		}
		return rest_ensure_response( array( 'success' => true, 'order' => bdmpos_correction_snapshot( $order ) ) );
	}

	$reason = sanitize_text_field( (string) $request->get_param( 'reason' ) );
	$actor = sanitize_text_field( (string) $request->get_param( 'actor' ) );
	$version = (string) $request->get_param( 'version' );
	$request_id = (string) $request->get_param( 'request_id' );
	$rows = $request->get_param( 'lines' );
	$fees = $request->get_param( 'fees' );
	$redeemed = $request->get_param( 'points_redeemed' );
	if ( '' === $actor || '' === $reason || strlen( $reason ) > 500 || ! preg_match( '/^[a-f0-9]{64}$/D', $version ) || ! preg_match( '/^[a-f0-9]{64}$/D', $request_id ) || ! is_array( $rows ) || count( $rows ) > 200 || ! is_array( $fees ) || count( $fees ) > 100 || ! is_int( $redeemed ) || $redeemed < 0 || $redeemed > 1000000 ) {
		return bdmpos_correction_error( 'Reden, versie, geldige productregels, kortingen en punten zijn verplicht.' );
	}
	$digest = hash( 'sha256', wp_json_encode( array( $version, $actor, $reason, $rows, $fees, $redeemed ) ) );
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
		if ( $redeemed && ! $before['customer_id'] ) { throw new DomainException( 'Punten inwisselen vereist een gekoppelde klant.' ); }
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
			$plans[] = array( 'old' => $old, 'product' => $product, 'replace' => $replace, 'quantity' => $qty, 'total' => $amount );
		}
		$stock_reduced = true;
		$fee_items = $order->get_items( 'fee' );
		$fee_plans = array();
		$fee_seen = array();
		$gross_cents = 0;
		foreach ( $plans as $plan ) { $gross_cents += (int) round( (float) $plan['total'] * 100 ); }
		$discount_cents = $redeemed * 5;
		foreach ( $fees as $fee ) {
			if ( ! is_array( $fee ) || ! isset( $fee['id'], $fee['name'], $fee['total'] ) || ! is_int( $fee['id'] ) || $fee['id'] < 0 || ! is_string( $fee['name'] ) ) {
				throw new DomainException( 'Ongeldige toeslag of korting.' );
			}
			$fee_id = $fee['id'];
			$name = sanitize_text_field( $fee['name'] );
			if ( ! $name || strlen( $name ) > 200 || 'punten ingewisseld' === strtolower( $name ) || ( $fee_id && ( ! isset( $fee_items[ $fee_id ] ) || isset( $fee_seen[ $fee_id ] ) || 'punten ingewisseld' === strtolower( $fee_items[ $fee_id ]->get_name() ) ) ) ) {
				throw new DomainException( 'Ongeldige of dubbele toeslag. Gebruik het puntenveld voor puntenkorting.' );
			}
			$amount = bdmpos_correction_money( $fee['total'], true );
			$cents = (int) round( (float) $amount * 100 );
			if ( $cents >= 0 ) { $gross_cents += $cents; } else { $discount_cents -= $cents; }
			if ( $fee_id ) { $fee_seen[ $fee_id ] = true; }
			$fee_plans[] = array( 'id' => $fee_id, 'name' => $name, 'total' => $amount );
		}
		if ( $discount_cents > $gross_cents ) { throw new DomainException( 'De kortingen zijn hoger dan het subtotaal.' ); }
		if ( $redeemed ) {
			$fee_plans[] = array( 'id' => 0, 'name' => 'Punten Ingewisseld', 'total' => wc_format_decimal( -$redeemed * 0.05, 2 ) );
		}
		$changed = count( $seen ) !== count( $existing ) || $redeemed !== $before['points_redeemed'] || count( $fee_plans ) !== count( $fee_items );
		foreach ( $plans as $plan ) {
			$old = $plan['old'];
			if ( $plan['replace'] || (int) $old->get_quantity() !== $plan['quantity'] || wc_format_decimal( $old->get_total(), 2 ) !== $plan['total'] ) { $changed = true; }
		}
		foreach ( $fee_plans as $fee ) {
			$old = $fee['id'] ? $fee_items[ $fee['id'] ] : null;
			if ( ! $old && 'Punten Ingewisseld' === $fee['name'] ) {
				foreach ( $fee_items as $candidate ) {
					if ( 'punten ingewisseld' === strtolower( $candidate->get_name() ) ) { $old = $candidate; break; }
				}
			}
			if ( ! $old || $old->get_name() !== $fee['name'] || wc_format_decimal( $old->get_total(), 2 ) !== $fee['total'] ) { $changed = true; }
		}
		if ( ! $changed && $before['customer_id'] && $before['points_earned'] !== bdmpos_correction_points_target( $before['total'] ) ) { $changed = true; }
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
				$item->set_subtotal( $plan['total'] );
				$item->set_total( $plan['total'] );
				$item->set_order_id( $id );
				$item->save();
				$order->add_item( $item );
				bdmpos_correction_stock( $item, $qty, $stock_reduced );
			} else {
				$qty_changed = (int) $old->get_quantity() !== $qty;
				$amount_changed = wc_format_decimal( $old->get_total(), 2 ) !== $plan['total'];
				if ( ! $qty_changed && ! $amount_changed ) { continue; }
				$old->set_quantity( $qty );
				if ( $amount_changed ) {
					$old->set_subtotal( $plan['total'] );
					$old->set_total( $plan['total'] );
				}
				$old->save();
				if ( $qty_changed ) { bdmpos_correction_stock( $old, $qty, $stock_reduced ); }
			}
		}
		foreach ( $fee_items as $fee_id => $fee_item ) {
			if ( ! isset( $fee_seen[ $fee_id ] ) ) { $order->remove_item( $fee_id ); }
		}
		foreach ( $fee_plans as $fee ) {
			$item = $fee['id'] ? $fee_items[ $fee['id'] ] : new WC_Order_Item_Fee();
			if ( ! $fee['id'] ) {
				$item->set_tax_status( 'none' );
				$item->set_order_id( $id );
			}
			if ( $fee['id'] && $item->get_name() === $fee['name'] && wc_format_decimal( $item->get_total(), 2 ) === $fee['total'] && wc_format_decimal( $item->get_amount(), 2 ) === $fee['total'] ) { continue; }
			$item->set_name( $fee['name'] );
			$item->set_amount( $fee['total'] );
			$item->set_total( $fee['total'] );
			$item->save();
			if ( ! $fee['id'] ) { $order->add_item( $item ); }
		}
		if ( '' === $order->get_meta( '_bdmpos_original_sale_total', true ) ) {
			$order->update_meta_data( '_bdmpos_original_sale_total', $before['total'] );
			$order->update_meta_data( '_bdmpos_original_payment', array(
				'total' => $before['total'], 'currency' => $before['currency'],
				'method' => $order->get_payment_method(), 'transaction_id' => $order->get_transaction_id(),
				'cash_given' => $order->get_meta( '_pos_cash_given', true ),
				'change_due' => $order->get_meta( '_pos_change_due', true ),
			) );
		}
		// Persist the marker before WooCommerce save hooks can inspect the order.
		$order->update_meta_data( '_bdmpos_corrected_sale', 'yes' );
		$order->calculate_totals( true );
		$points = bdmpos_correction_points( $order, $before['points_earned'], $before['points_redeemed'], $redeemed, $request_id );
		$order->update_meta_data( $meta_key, $digest );
		$order->save();
		$after = bdmpos_correction_snapshot( $order );
		$describe = static function ( $snapshot ) {
			return implode( '; ', array_map( static function ( $line ) {
				return sprintf( '%s (#%d/%d) × %s, %s excl. btw', $line['name'], $line['product_id'], $line['variation_id'], $line['quantity'], $line['total'] );
			}, $snapshot['lines'] ) );
		};
		$note = sprintf( "POS-correctie door %s. Reden: %s\nVoor: %s\nNa: %s\nTotaal: %s → %s %s\nVerdiende punten: %d → %d; ingewisseld: %d → %d; saldomutatie: %+d\nKosten/kortingen voor: %s\nKosten/kortingen na: %s\nAdministratieve correctie; geen nieuwe betaling of terugbetaling uitgevoerd.", $actor, $reason, $describe( $before ), $describe( $after ), $before['total'], $after['total'], $after['currency'], $before['points_earned'], $points['earned'], $before['points_redeemed'], $points['redeemed'], $points['delta'], wp_json_encode( $before['fees'] ), wp_json_encode( $after['fees'] ) );
		if ( ! $order->add_order_note( $note, false, false ) ) { throw new RuntimeException( 'Correctielog kon niet worden opgeslagen.' ); }
		if ( false === $wpdb->query( 'COMMIT' ) ) { throw new RuntimeException( 'Database-transactie kon niet worden bevestigd.' ); }
		$transaction = false;
		return rest_ensure_response( array( 'success' => true, 'order' => $after, 'points_delta' => $points['delta'] ) );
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
