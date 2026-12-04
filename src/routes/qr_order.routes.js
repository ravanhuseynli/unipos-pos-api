const express = require('express');
const router = express.Router();
const { getTable, getRestaurant, getFreeTables, createOrder, getOrder, cancelOrder } = require('../controllers/qr_order.controller');

router.get('/table/:token', getTable);
router.get('/restaurant/:username', getRestaurant);
router.get('/restaurant/:username/tables', getFreeTables);
router.post('/', createOrder);
router.get('/:uuid', getOrder);
router.post('/:uuid/cancel', cancelOrder);

module.exports = router;
