const express = require('express');
const uploadController = require('../../controllers/upload.controller');
const auth = require('../../middlewares/auth');
const uploadSingle = require('../../middlewares/upload');

const router = express.Router();

router.post('/', auth, uploadSingle, uploadController.uploadFile);
router.post('/file', auth, uploadSingle, uploadController.uploadFile);

module.exports = router;
