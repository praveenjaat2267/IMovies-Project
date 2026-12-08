const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const bcrypt = require('bcryptjs');
require('dotenv').config();

const { requestHandler } = require('./utils/sentry');
const { notFound, errorHandler } = require('./middleware/errorHandler');

const app = express();

// Sentry request handler (must be first middleware)
app.use(requestHandler);

// Body Parser & CORS Configuration
app.use(express.json());
app.use(cors({
    origin: '*',
    methods: ['GET', 'POST', 'PUT', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Authorization']
}));

// Modular MVC API Routes
app.use('/api/auth', require('./routes/auth.routes'));
app.use('/api/movies', require('./routes/movie.routes'));
app.use('/api/theaters', require('./routes/theater.routes'));
app.use('/api/shows', require('./routes/show.routes'));
app.use('/api/bookings', require('./routes/booking.routes'));
app.use('/api/reviews', require('./routes/review.routes'));

// Health Check & MongoDB Keep-Alive Endpoint
app.get('/api/health', async (req, res) => {
    try {
        if (mongoose.connection.readyState !== 1 || !mongoose.connection.db) {
            return res.status(503).json({
                status: 'error',
                db: 'disconnected',
                timestamp: new Date().toISOString()
            });
        }

        await mongoose.connection.db.admin().ping();
        res.json({
            status: 'ok',
            db: 'connected',
            message: 'IMovies RESTful API is running in MVC pattern',
            timestamp: new Date().toISOString()
        });
    } catch (err) {
        res.status(503).json({
            status: 'error',
            db: 'disconnected',
            message: err.message,
            timestamp: new Date().toISOString()
        });
    }
});

// Sentry error handler (must be before any other error middleware)
app.use(require('./utils/sentry').errorHandler);

// Centralized Error Handling Middlewares
app.use(notFound);
app.use(errorHandler);

// Database Seeding & Resilient Connection
const Movie = require('./models/Movie');
const User = require('./models/User');
const Review = require('./models/Review');
const { seedAllShows } = require('./utils/showSeeder');

mongoose.connection.on('error', (err) => {
    console.error('MongoDB connection error:', err.message);
});

const connectWithRetry = async (maxRetries = 5, baseDelayMs = 2000) => {
    if (!process.env.MONGO_URI) {
        throw new Error('MONGO_URI environment variable is not set');
    }

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            await mongoose.connect(process.env.MONGO_URI);
            console.log('MongoDB Connected Successfully');
            return;
        } catch (err) {
            const isServerSelectionError =
                err.name === 'MongooseServerSelectionError' ||
                /ServerSelectionError|ECONNREFUSED|ETIMEDOUT/i.test(err.message);

            console.error(`Database connection attempt ${attempt}/${maxRetries} failed:`, err.message);

            if (isServerSelectionError) {
                console.error(
                    'MongoDB Atlas hint: Verify that your M0 cluster is resumed in MongoDB Atlas and your IP address is allowlisted under Network Access.'
                );
            }

            if (attempt === maxRetries) {
                throw err;
            }

            const delay = baseDelayMs * Math.pow(2, attempt - 1);
            console.log(`Retrying MongoDB connection in ${delay / 1000}s...`);
            await new Promise((resolve) => setTimeout(resolve, delay));
        }
    }
};

const seedDatabase = async () => {
    // 1. Seed or Upgrade Movies to 8 Real-World Blockbusters
    for (const movieData of (Movie.blockbusters || [])) {
        await Movie.findOneAndUpdate(
            { title: movieData.title },
            { $set: movieData },
            { upsert: true, returnDocument: 'after' }
        );
    }
    const seededMovies = await Movie.find();
    console.log(`Synced ${seededMovies.length} blockbuster movies with banners & showtimes!`);

    // 2 & 3. Seed / Sync Theaters + Shows for all movies across all cities
    await seedAllShows(seededMovies);

    // 4. Upsert Verified Demo Admin in User collection (non-production only)
    if (
        process.env.NODE_ENV !== 'production' &&
        process.env.DEMO_ADMIN_EMAIL &&
        process.env.DEMO_ADMIN_PASSWORD
    ) {
        const demoEmail = process.env.DEMO_ADMIN_EMAIL.toLowerCase().trim();
        const demoPhone = process.env.DEMO_ADMIN_PHONE || '+919876500001';
        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(process.env.DEMO_ADMIN_PASSWORD, salt);

        await User.findOneAndUpdate(
            { email: demoEmail },
            {
                $set: {
                    password: hashedPassword,
                    role: 'admin',
                    isEmailVerified: true,
                    isPhoneVerified: true
                },
                $setOnInsert: {
                    username: 'demo_admin',
                    name: 'IMovies Demo Admin',
                    email: demoEmail,
                    phone: demoPhone
                }
            },
            { upsert: true, returnDocument: 'after' }
        );
        console.log(`Verified demo admin synced in User model: ${demoEmail}`);
    }

    // 5. Seed Sample Review if none exists
    const reviewCount = await Review.countDocuments();
    if (reviewCount === 0 && seededMovies.length > 0) {
        const adminUser = await User.findOne({ role: 'admin' });
        if (adminUser) {
            await Review.create({
                userId: adminUser._id,
                userName: adminUser.name,
                movieId: seededMovies[0]._id,
                rating: 5,
                comment: 'Mind-bending visual masterpiece by Christopher Nolan! Absolute must-watch on IMAX.'
            });
            console.log('Sample review seeded!');
        }
    }
};

connectWithRetry()
    .then(seedDatabase)
    .catch((err) => console.error('Database initialization failed after retries:', err.message));

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
    console.log(`Server is running on port ${PORT}`);
});
