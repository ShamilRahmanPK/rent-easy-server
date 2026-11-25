-- AlterTable
ALTER TABLE `Unit` MODIFY `status` ENUM('Vacant', 'Occupied', 'UnderMaintenance', 'Reserved') NOT NULL DEFAULT 'Vacant';

-- AlterTable
ALTER TABLE `FileAsset` ADD COLUMN `caseMessageId` VARCHAR(191) NULL,
    ADD COLUMN `paymentId` VARCHAR(191) NULL,
    MODIFY `kind` ENUM('property_photo', 'unit_photo', 'ownership_document', 'avatar', 'id_document', 'transfer_document', 'maintenance_photo', 'case_file', 'payment_receipt') NOT NULL;

-- AlterTable
ALTER TABLE `RentRequest` ADD COLUMN `assignedAdminId` VARCHAR(191) NULL,
    ADD COLUMN `closedReason` VARCHAR(300) NULL,
    ADD COLUMN `completedAt` DATETIME(3) NULL,
    ADD COLUMN `hasPets` BOOLEAN NULL,
    ADD COLUMN `lastActivityAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    ADD COLUMN `leaseMonths` INTEGER NULL,
    ADD COLUMN `moveInDate` DATE NULL,
    ADD COLUMN `nudgedAt` DATETIME(3) NULL,
    ADD COLUMN `occupants` INTEGER NULL,
    ADD COLUMN `occupation` VARCHAR(160) NULL,
    ADD COLUMN `offerLeaseMonths` INTEGER NULL,
    ADD COLUMN `offerMoveIn` DATE NULL,
    ADD COLUMN `offerNote` TEXT NULL,
    ADD COLUMN `offerRent` DECIMAL(12, 2) NULL,
    ADD COLUMN `offeredAt` DATETIME(3) NULL,
    ADD COLUMN `ownerDecidedAt` DATETIME(3) NULL,
    ADD COLUMN `ownerDecision` ENUM('accepted', 'declined') NULL,
    ADD COLUMN `ownerNote` TEXT NULL,
    ADD COLUMN `renterConfirmedAt` DATETIME(3) NULL,
    ADD COLUMN `reservedUntil` DATETIME(3) NULL,
    ADD COLUMN `stage` ENUM('Submitted', 'InReview', 'RenterConfirmed', 'OfferedToOwner', 'OwnerAccepted', 'OwnerDeclined', 'Completed', 'Closed') NOT NULL DEFAULT 'Submitted';

-- CreateTable
CREATE TABLE `CaseMessage` (
    `id` VARCHAR(191) NOT NULL,
    `caseId` VARCHAR(191) NOT NULL,
    `thread` ENUM('renter', 'owner', 'internal') NOT NULL,
    `authorId` VARCHAR(191) NULL,
    `authorKind` VARCHAR(12) NOT NULL,
    `body` TEXT NOT NULL,
    `masked` BOOLEAN NOT NULL DEFAULT false,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `CaseMessage_caseId_thread_createdAt_idx`(`caseId`, `thread`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `CasePayment` (
    `id` VARCHAR(191) NOT NULL,
    `caseId` VARCHAR(191) NOT NULL,
    `kind` ENUM('advance', 'service_fee', 'refund', 'applied_to_rent') NOT NULL,
    `amount` DECIMAL(12, 2) NOT NULL,
    `method` ENUM('gcash', 'maya', 'bank', 'cash', 'other') NOT NULL,
    `reference` VARCHAR(120) NULL,
    `note` TEXT NULL,
    `receivedAt` DATETIME(3) NOT NULL,
    `recordedById` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `CasePayment_caseId_idx`(`caseId`),
    INDEX `CasePayment_kind_receivedAt_idx`(`kind`, `receivedAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX `FileAsset_caseMessageId_idx` ON `FileAsset`(`caseMessageId`);

-- CreateIndex
CREATE INDEX `FileAsset_paymentId_idx` ON `FileAsset`(`paymentId`);

-- CreateIndex
CREATE INDEX `RentRequest_stage_lastActivityAt_idx` ON `RentRequest`(`stage`, `lastActivityAt`);

-- CreateIndex
CREATE INDEX `RentRequest_assignedAdminId_idx` ON `RentRequest`(`assignedAdminId`);

-- AddForeignKey
ALTER TABLE `FileAsset` ADD CONSTRAINT `FileAsset_caseMessageId_fkey` FOREIGN KEY (`caseMessageId`) REFERENCES `CaseMessage`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FileAsset` ADD CONSTRAINT `FileAsset_paymentId_fkey` FOREIGN KEY (`paymentId`) REFERENCES `CasePayment`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `RentRequest` ADD CONSTRAINT `RentRequest_assignedAdminId_fkey` FOREIGN KEY (`assignedAdminId`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `CaseMessage` ADD CONSTRAINT `CaseMessage_caseId_fkey` FOREIGN KEY (`caseId`) REFERENCES `RentRequest`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `CaseMessage` ADD CONSTRAINT `CaseMessage_authorId_fkey` FOREIGN KEY (`authorId`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `CasePayment` ADD CONSTRAINT `CasePayment_caseId_fkey` FOREIGN KEY (`caseId`) REFERENCES `RentRequest`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `CasePayment` ADD CONSTRAINT `CasePayment_recordedById_fkey` FOREIGN KEY (`recordedById`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;


-- Requests that were already decided under the old process are finished cases.
UPDATE `RentRequest` SET `stage` = 'Completed', `completedAt` = COALESCE(`decidedAt`, `createdAt`) WHERE `status` = 'Approved';
UPDATE `RentRequest` SET `stage` = 'Closed' WHERE `status` IN ('Rejected', 'Cancelled');
