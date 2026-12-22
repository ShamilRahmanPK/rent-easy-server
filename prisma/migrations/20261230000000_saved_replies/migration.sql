-- CreateTable
CREATE TABLE `ReplyTemplate` (
    `id` VARCHAR(191) NOT NULL,
    `title` VARCHAR(120) NOT NULL,
    `body` TEXT NOT NULL,
    `kind` VARCHAR(20) NOT NULL DEFAULT 'all',
    `sortOrder` INTEGER NOT NULL DEFAULT 0,
    `active` BOOLEAN NOT NULL DEFAULT true,
    `createdById` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `ReplyTemplate_active_kind_sortOrder_idx`(`active`, `kind`, `sortOrder`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- A few starting replies. The team can change or remove them.
INSERT INTO `ReplyTemplate` (`id`, `title`, `body`, `kind`, `sortOrder`, `updatedAt`) VALUES
('reply_seed_01', 'We are on it', 'Hi {name}, thank you for your message. We have it and we are looking into it. We will update you here as soon as we have news.', 'all', 10, CURRENT_TIMESTAMP(3)),
('reply_seed_02', 'We need a little more information', 'Hi {name}, to move this forward we need a little more information from you. Could you please reply here with the details? Thank you.', 'all', 20, CURRENT_TIMESTAMP(3)),
('reply_seed_03', 'Documents received', 'Hi {name}, we have received your documents and we are checking them now. We will tell you the next step here within one working day.', 'rent', 10, CURRENT_TIMESTAMP(3)),
('reply_seed_04', 'Viewing is possible', 'Hi {name}, the owner is happy for you to view the home. Please reply here with two days and times that suit you and we will confirm one.', 'rent', 20, CURRENT_TIMESTAMP(3)),
('reply_seed_05', 'Please send a photo', 'Hi {name}, could you please add a clear photo or short description of the problem? It helps us send the right person the first time.', 'repair', 10, CURRENT_TIMESTAMP(3)),
('reply_seed_06', 'Technician is booked', 'Hi {name}, we have booked a technician for this repair. Please make sure someone can let them in. We will confirm the time here.', 'repair', 20, CURRENT_TIMESTAMP(3)),
('reply_seed_07', 'Payment received', 'Hi {name}, we have received your payment and marked the bill as paid. Thank you.', 'payment', 10, CURRENT_TIMESTAMP(3)),
('reply_seed_08', 'We could not find your payment', 'Hi {name}, we could not find this payment yet. Please check the reference number and upload a clear photo of the receipt so we can match it.', 'payment', 20, CURRENT_TIMESTAMP(3));
